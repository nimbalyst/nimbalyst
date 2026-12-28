#!/bin/sh
# Upload the iOS app to App Store Connect (TestFlight) without opening Xcode.
#
#   scripts/ios-testflight-upload.sh                        archive this checkout, then upload
#   SOURCE_DIR=/path/to/worktree scripts/ios-testflight-upload.sh
#   ARCHIVE=/path/to/NimbalystApp.xcarchive scripts/ios-testflight-upload.sh
#
# SOURCE_DIR is the checkout to archive. It must have no uncommitted changes, which
# would otherwise ship in the build, so use a worktree of the release commit when this
# checkout has other work in it. It needs `pnpm install`. An existing ARCHIVE is
# uploaded as it is. Run the script from this checkout either way: the keywicket grant
# belongs to it.
#
# Upload needs an App Store Connect API key for the app's own team. It is read from the
# keywicket account nimbalyst-asc (ASC_API_KEY_P8, ASC_KEY_ID, ASC_ISSUER_ID);
# xcodebuild gets the .p8 as a temporary 0600 file that is deleted when it ends.
set -eu

cd "$(dirname "$0")/.."
ROOT=$PWD
SOURCE_DIR=${SOURCE_DIR:-$ROOT}
ACCOUNT=${ASC_ACCOUNT:-nimbalyst-asc}
IOS=packages/ios/NimbalystApp
TEAM=$(sed -n 's/^ *DEVELOPMENT_TEAM: *"\{0,1\}\([A-Z0-9]*\)"\{0,1\}.*/\1/p' "$ROOT/$IOS/project.yml" | head -1)

plist() { /usr/libexec/PlistBuddy -c "Print :$2" "$1"; }

if [ -n "${ARCHIVE:-}" ]; then
	OUT_DIR=$ROOT/nimbalyst-local/ios-upload
	mkdir -p "$OUT_DIR"
else
	if [ -n "$(git -C "$SOURCE_DIR" status --porcelain --untracked-files=no)" ]; then
		echo "error: $SOURCE_DIR has uncommitted changes, which would ship in the build." >&2
		echo "Set SOURCE_DIR to a clean worktree of the release commit." >&2
		exit 1
	fi
	INFO=$SOURCE_DIR/$IOS/Sources/Info.plist
	OUT_DIR=$ROOT/nimbalyst-local/ios-upload/$(plist "$INFO" CFBundleShortVersionString)-$(plist "$INFO" CFBundleVersion)
	ARCHIVE=$OUT_DIR/NimbalystApp.xcarchive
	mkdir -p "$OUT_DIR"
	# The editor web bundle imports this package's gitignored dist, which a fresh
	# worktree does not have.
	pnpm -C "$SOURCE_DIR" --filter @nimbalyst/extension-sdk build >"$OUT_DIR/workspace-deps.log" 2>&1 || {
		echo "error: extension-sdk build failed; see $OUT_DIR/workspace-deps.log" >&2
		exit 1
	}
	echo "Archiving $(git -C "$SOURCE_DIR" log -1 --format='%h %s')"
	xcodebuild archive -project "$SOURCE_DIR/$IOS/NimbalystApp.xcodeproj" -scheme NimbalystApp \
		-destination 'generic/platform=iOS' -archivePath "$ARCHIVE" -allowProvisioningUpdates \
		>"$OUT_DIR/archive.log" 2>&1 || {
		grep -E 'error:' "$OUT_DIR/archive.log" | head -20 >&2
		echo "error: archive failed; see $OUT_DIR/archive.log" >&2
		exit 1
	}
fi

# Without the widget there is no Live Activity, and the build still uploads cleanly.
APP=$ARCHIVE/Products/Applications/NimbalystApp.app
WIDGET=$APP/PlugIns/NimbalystWidgets.appex
[ -d "$WIDGET" ] || { echo "error: $ARCHIVE has no NimbalystWidgets.appex" >&2; exit 1; }
VERSION=$(plist "$APP/Info.plist" CFBundleShortVersionString)
BUILD=$(plist "$APP/Info.plist" CFBundleVersion)
[ "$(plist "$WIDGET/Info.plist" CFBundleShortVersionString) $(plist "$WIDGET/Info.plist" CFBundleVersion)" = "$VERSION $BUILD" ] || {
	echo "error: the widget's version does not match the app's ($VERSION build $BUILD)" >&2
	exit 1
}

OPTIONS=$OUT_DIR/ExportOptions.plist
cat >"$OPTIONS" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>method</key><string>app-store-connect</string>
	<key>destination</key><string>upload</string>
	<key>teamID</key><string>$TEAM</string>
	<key>signingStyle</key><string>automatic</string>
	<key>uploadSymbols</key><true/>
	<key>manageAppVersionAndBuildNumber</key><false/>
</dict>
</plist>
PLIST

LOG=$OUT_DIR/upload-$VERSION-$BUILD.log
echo "Uploading $VERSION (build $BUILD) for team $TEAM"
: >"$LOG"
# The inner shell takes its paths as arguments, so none of them are parsed as code.
status=0
# shellcheck disable=SC2016
wicket exec "$ACCOUNT/ASC_API_KEY_P8" "$ACCOUNT/ASC_KEY_ID" "$ACCOUNT/ASC_ISSUER_ID" \
	--file "$ACCOUNT/ASC_API_KEY_P8=ASC_KEY_PATH" \
	--request \
	--reason "Upload Nimbalyst iOS $VERSION build $BUILD to TestFlight for the Nimbalyst App Store Connect team" \
	-- sh -c '
		set -eu
		# A single-line 1Password field turns the line breaks of the key into spaces,
		# which Apple rejects. Put them back in the temporary file.
		if [ "$(wc -l <"$ASC_KEY_PATH")" -lt 3 ]; then
			body=$(sed -e "s/-----[A-Z ]*-----//g" "$ASC_KEY_PATH" | tr -d " \r\n" | fold -w 64)
			printf "%s\n" "-----BEGIN PRIVATE KEY-----" "$body" "-----END PRIVATE KEY-----" >"$ASC_KEY_PATH"
			unset body
		fi
		xcodebuild -exportArchive -archivePath "$1" -exportOptionsPlist "$2" -exportPath "$3" \
			-allowProvisioningUpdates -authenticationKeyPath "$ASC_KEY_PATH" \
			-authenticationKeyID "$ASC_KEY_ID" -authenticationKeyIssuerID "$ASC_ISSUER_ID" >"$4" 2>&1
	' upload "$ARCHIVE" "$OPTIONS" "$OUT_DIR/export" "$LOG" || status=$?

if [ "$status" -ne 0 ]; then
	grep -E 'error:|FAILED' "$LOG" | tail -10 >&2 || true
	echo "error: upload failed (exit $status); see $LOG" >&2
	exit "$status"
fi
grep -E 'Upload succeeded|EXPORT SUCCEEDED' "$LOG" || { echo "error: no success line in $LOG" >&2; exit 1; }
echo "Uploaded $VERSION (build $BUILD). App Store Connect processes it before TestFlight offers it."
