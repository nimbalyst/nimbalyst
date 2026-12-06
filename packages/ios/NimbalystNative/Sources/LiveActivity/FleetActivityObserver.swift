import Foundation
#if os(iOS)
import ActivityKit
#endif

/// ActivityKit is unavailable in host unit tests. This boundary lets those tests
/// exercise the controller's actual permission and ownership transitions.
@MainActor
protocol FleetActivityObserving: AnyObject {
    var areActivitiesEnabled: Bool { get }
    /// Activities iOS still shows (not ended or dismissed).
    var liveActivityIds: Set<String> { get }
    func start(pushToken: @escaping (String) -> Void,
               updateToken: @escaping (String, String) -> Void,
               ended: @escaping (String) -> Void)
    func reconcile()
    func stop()
    func endAll() async
}

/// Which cards to end when iOS is showing more than one.
///
/// The server keeps one update token per phone. A start it could not confirm is
/// retried, and each retry that lands is another card; every card but the one
/// whose token the server holds can be neither updated nor ended and sits on the
/// Lock Screen going stale. The card with the newest snapshot stays.
enum FleetActivityDuplicates {
    static func surplus(_ cards: [(id: String, updatedAt: Int)]) -> [String] {
        // Ties break on id so the answer does not depend on listing order.
        let newestFirst = cards.sorted { ($0.updatedAt, $0.id) > ($1.updatedAt, $1.id) }
        return newestFirst.dropFirst().map(\.id)
    }
}

@MainActor
final class FleetActivityObserver: FleetActivityObserving {
    #if os(iOS)
    private var tasks: [Task<Void, Never>] = []
    private var activityTasks: [String: [Task<Void, Never>]] = [:]
    private var pushToken: ((String) -> Void)?
    private var updateToken: ((String, String) -> Void)?
    private var ended: ((String) -> Void)?

    var areActivitiesEnabled: Bool { ActivityAuthorizationInfo().areActivitiesEnabled }

    var liveActivityIds: Set<String> {
        Set(Activity<FleetActivityAttributes>.activities
            .filter { $0.activityState != .ended && $0.activityState != .dismissed }
            .map(\.id))
    }

    func start(pushToken: @escaping (String) -> Void,
               updateToken: @escaping (String, String) -> Void,
               ended: @escaping (String) -> Void) {
        guard tasks.isEmpty else { return }
        self.pushToken = pushToken
        self.updateToken = updateToken
        self.ended = ended
        tasks.append(Task { [weak self] in
            for await data in Activity<FleetActivityAttributes>.pushToStartTokenUpdates {
                guard !Task.isCancelled else { return }
                self?.pushToken?(Self.hex(data))
            }
        })
        tasks.append(Task { [weak self] in
            for await activity in Activity<FleetActivityAttributes>.activityUpdates {
                guard !Task.isCancelled else { return }
                self?.observe(activity)
                self?.endSurplus()
            }
        })
    }

    func reconcile() {
        if let token = Activity<FleetActivityAttributes>.pushToStartToken {
            pushToken?(Self.hex(token))
        }
        let activities = Activity<FleetActivityAttributes>.activities
        let currentIds = Set(activities.map(\.id))
        for id in Array(activityTasks.keys) where !currentIds.contains(id) { retire(id) }
        let surplus = endSurplus()
        for activity in activities where !surplus.contains(activity.id) {
            if activity.activityState == .ended || activity.activityState == .dismissed {
                retire(activity.id)
            } else {
                observe(activity)
                if let token = activity.pushToken { updateToken?(activity.id, Self.hex(token)) }
            }
        }
    }

    private func observe(_ activity: Activity<FleetActivityAttributes>) {
        guard activity.activityState != .ended, activity.activityState != .dismissed else {
            retire(activity.id)
            return
        }
        guard activityTasks[activity.id] == nil else { return }
        let tokenTask = Task { [weak self] in
            for await data in activity.pushTokenUpdates {
                guard !Task.isCancelled, let self, self.activityTasks[activity.id] != nil else { return }
                self.updateToken?(activity.id, Self.hex(data))
            }
        }
        let stateTask = Task { [weak self] in
            for await state in activity.activityStateUpdates {
                guard !Task.isCancelled else { return }
                if state == .ended || state == .dismissed { self?.retire(activity.id) }
            }
        }
        activityTasks[activity.id] = [tokenTask, stateTask]
    }

    /// Ends every live card but the newest and reports them ended, so the
    /// controller drops a token that belonged to one of them.
    @discardableResult
    private func endSurplus() -> Set<String> {
        let live = Activity<FleetActivityAttributes>.activities
            .filter { $0.activityState != .ended && $0.activityState != .dismissed }
        let surplus = Set(FleetActivityDuplicates.surplus(
            live.map { (id: $0.id, updatedAt: $0.content.state.updatedAt) }
        ))
        guard !surplus.isEmpty else { return surplus }
        for id in surplus { retire(id) }
        // Looked up again by id inside the task: an `Activity` cannot be sent
        // across the task boundary.
        Task { @MainActor in
            for activity in Activity<FleetActivityAttributes>.activities where surplus.contains(activity.id) {
                await activity.end(nil, dismissalPolicy: .immediate)
            }
        }
        return surplus
    }

    private func retire(_ id: String) {
        for task in activityTasks.removeValue(forKey: id) ?? [] { task.cancel() }
        ended?(id)
    }

    func stop() {
        for task in tasks { task.cancel() }
        tasks.removeAll()
        for group in activityTasks.values { for task in group { task.cancel() } }
        activityTasks.removeAll()
        pushToken = nil
        updateToken = nil
        ended = nil
    }

    func endAll() async {
        for activity in Activity<FleetActivityAttributes>.activities {
            await activity.end(nil, dismissalPolicy: .immediate)
        }
    }

    private static func hex(_ data: Data) -> String { data.map { String(format: "%02x", $0) }.joined() }
    #else
    var areActivitiesEnabled: Bool { false }
    var liveActivityIds: Set<String> { [] }
    func start(pushToken: @escaping (String) -> Void, updateToken: @escaping (String, String) -> Void, ended: @escaping (String) -> Void) {}
    func reconcile() {}
    func stop() {}
    func endAll() async {}
    #endif
}
