import { defineConfig, defineEvent, defineSegment } from '@usercurrent/cli';

// Owner publication only. Undeclared events remain accepted and queryable.
// Keep wire names: the current CLI still rejects camelCase property names.
// Its default ConfigDef supports events/segments, but not traits, privacy,
// dashboards or insights. The named exports below preserve those platform
// definitions for owner import; uc validate does not validate named exports.
// defineDashboard/defineInsight are not exported by @usercurrent/cli yet.

const events = [
  defineEvent({"name":"user_created","description":"First launch of an install; first_seen_version is a trait."}),
  defineEvent({"name":"daily_active","description":"daily active"}),
  defineEvent({"name":"ai_message_sent","description":"ai message sent"}),
  defineEvent({"name":"onboarding_completed","description":"onboarding completed"}),
  defineEvent({"name":"first_launch_claude_check","description":"first launch claude check"}),
  defineEvent({"name":"trust_dialog_saved","description":"trust dialog saved"}),
  defineEvent({"name":"file_created","description":"file created"}),
  defineEvent({"name":"create_ai_session","description":"create ai session"}),
  defineEvent({"name":"editor_type_opened","description":"editor type opened","properties":{"editorCategory":{"type":"string"}}}),
  defineEvent({"name":"uncaught_error","description":"uncaught error"}),
  defineEvent({"name":"known_error","description":"known error"}),
  defineEvent({"name":"file_save_failed","description":"file save failed"}),
  defineEvent({"name":"database_error","description":"database error"}),
  defineEvent({"name":"update_error","description":"update error"}),
  defineEvent({"name":"extension_marketplace_viewed","description":"extension marketplace viewed"}),
  defineEvent({"name":"extension_marketplace_installed","description":"extension marketplace installed","properties":{"extensionId":{"type":"string"},"source":{"type":"string","values":["marketplace","github-url"]}}}),
  defineEvent({"name":"extension_marketplace_uninstalled","description":"extension marketplace uninstalled"}),
  defineEvent({"name":"extension_marketplace_updated","description":"extension marketplace updated"}),
  defineEvent({"name":"extension_toggled","description":"extension toggled"}),
  defineEvent({"name":"extension_claude_plugin_toggled","description":"extension claude plugin toggled"}),
  defineEvent({"name":"extension_panel_toggled","description":"extension panel toggled"}),
  defineEvent({"name":"ai_message_queued","description":"ai message queued"}),
  defineEvent({"name":"ai_response_received","description":"ai response received"}),
  defineEvent({"name":"ai_stream_interrupted","description":"ai stream interrupted"}),
  defineEvent({"name":"ai_request_failed","description":"ai request failed"}),
  defineEvent({"name":"ai_session_resumed","description":"ai session resumed"}),
  defineEvent({"name":"cancel_ai_request","description":"cancel ai request"}),
  defineEvent({"name":"claude_code_session_started","description":"claude code session started"}),
  defineEvent({"name":"codex_session_started","description":"codex session started"}),
  defineEvent({"name":"blitz_created","description":"blitz created"}),
  defineEvent({"name":"ai_diff_accepted","description":"ai diff accepted"}),
  defineEvent({"name":"ai_diff_rejected","description":"ai diff rejected"}),
  defineEvent({"name":"tool_permission_responded","description":"tool permission responded"}),
  defineEvent({"name":"ask_user_question_answered","description":"ask user question answered"}),
  defineEvent({"name":"ask_user_question_cancelled","description":"ask user question cancelled"}),
  defineEvent({"name":"exit_plan_mode_response","description":"exit plan mode response"}),
  defineEvent({"name":"git_commit_proposal_response","description":"git commit proposal response"}),
  defineEvent({"name":"ai_effort_level_changed","description":"ai effort level changed"}),
  defineEvent({"name":"ai_thinking_mode_changed","description":"ai thinking mode changed"}),
  defineEvent({"name":"voice_session_started","description":"voice session started"}),
  defineEvent({"name":"voice_prompt_submitted","description":"voice prompt submitted"}),
  defineEvent({"name":"mobile_ai_message_sent","description":"mobile ai message sent"}),
  defineEvent({"name":"mobile_session_created","description":"mobile session created"}),
  defineEvent({"name":"mobile_ask_user_question_response","description":"mobile ask user question response"}),
  defineEvent({"name":"mobile_tool_permission_response","description":"mobile tool permission response"}),
  defineEvent({"name":"mobile_exit_plan_mode_response","description":"mobile exit plan mode response"}),
  defineEvent({"name":"mobile_git_commit_response","description":"mobile git commit response"}),
  defineEvent({"name":"mobile_session_load_error","description":"mobile session load error"}),
  defineEvent({"name":"mobile_sync_error","description":"mobile sync error"}),
];

const segments = [defineSegment({"id":"not_internal","name":"Not internal","condition":{"kind":"trait","trait":"is_dev_user","op":"neq","value":true}})];

export default defineConfig({ events, segments });

// Platform tracking plan. Only tile/breakdown properties are typed, plus the
// ten agreed traits. Platform retention uses context.platform, not a property.
// No path, filePath, workspacePath, documentId, sessionId, email or URL is
// declared: none is sent as an event property by these selected emitters.
// The four prohibited fields below ARE emitted: onboardingAnalytics.ts sends
// custom_role_text/referral_search_detail/referral_other_detail, and iOS
// SessionListLoadFailure.swift sends detail on mobile_session_load_error.
// Client filtering remains primary; this is not a project-wide prohibition.
export const trackingPlan = {
  "v": 0,
  "strict": false,
  "events": [
    {
      "name": "user_created",
      "description": "First launch of an install; first_seen_version is a trait."
    },
    {
      "name": "daily_active",
      "description": "daily active"
    },
    {
      "name": "ai_message_sent",
      "description": "ai message sent"
    },
    {
      "name": "onboarding_completed",
      "description": "onboarding completed",
      "properties": {
        "custom_role_text": {
          "type": "string",
          "privacy": {
            "piiClass": "prohibited"
          }
        },
        "referral_search_detail": {
          "type": "string",
          "privacy": {
            "piiClass": "prohibited"
          }
        },
        "referral_other_detail": {
          "type": "string",
          "privacy": {
            "piiClass": "prohibited"
          }
        }
      }
    },
    {
      "name": "first_launch_claude_check",
      "description": "first launch claude check"
    },
    {
      "name": "trust_dialog_saved",
      "description": "trust dialog saved"
    },
    {
      "name": "file_created",
      "description": "file created"
    },
    {
      "name": "create_ai_session",
      "description": "create ai session"
    },
    {
      "name": "editor_type_opened",
      "description": "editor type opened",
      "properties": {
        "editorCategory": {
          "type": "string"
        }
      }
    },
    {
      "name": "uncaught_error",
      "description": "uncaught error"
    },
    {
      "name": "known_error",
      "description": "known error"
    },
    {
      "name": "file_save_failed",
      "description": "file save failed"
    },
    {
      "name": "database_error",
      "description": "database error"
    },
    {
      "name": "update_error",
      "description": "update error"
    },
    {
      "name": "extension_marketplace_viewed",
      "description": "extension marketplace viewed"
    },
    {
      "name": "extension_marketplace_installed",
      "description": "extension marketplace installed",
      "properties": {
        "extensionId": {
          "type": "string"
        },
        "source": {
          "type": "string",
          "values": [
            "marketplace",
            "github-url"
          ]
        }
      }
    },
    {
      "name": "extension_marketplace_uninstalled",
      "description": "extension marketplace uninstalled"
    },
    {
      "name": "extension_marketplace_updated",
      "description": "extension marketplace updated"
    },
    {
      "name": "extension_toggled",
      "description": "extension toggled"
    },
    {
      "name": "extension_claude_plugin_toggled",
      "description": "extension claude plugin toggled"
    },
    {
      "name": "extension_panel_toggled",
      "description": "extension panel toggled"
    },
    {
      "name": "ai_message_queued",
      "description": "ai message queued"
    },
    {
      "name": "ai_response_received",
      "description": "ai response received"
    },
    {
      "name": "ai_stream_interrupted",
      "description": "ai stream interrupted"
    },
    {
      "name": "ai_request_failed",
      "description": "ai request failed"
    },
    {
      "name": "ai_session_resumed",
      "description": "ai session resumed"
    },
    {
      "name": "cancel_ai_request",
      "description": "cancel ai request"
    },
    {
      "name": "claude_code_session_started",
      "description": "claude code session started"
    },
    {
      "name": "codex_session_started",
      "description": "codex session started"
    },
    {
      "name": "blitz_created",
      "description": "blitz created"
    },
    {
      "name": "ai_diff_accepted",
      "description": "ai diff accepted"
    },
    {
      "name": "ai_diff_rejected",
      "description": "ai diff rejected"
    },
    {
      "name": "tool_permission_responded",
      "description": "tool permission responded"
    },
    {
      "name": "ask_user_question_answered",
      "description": "ask user question answered"
    },
    {
      "name": "ask_user_question_cancelled",
      "description": "ask user question cancelled"
    },
    {
      "name": "exit_plan_mode_response",
      "description": "exit plan mode response"
    },
    {
      "name": "git_commit_proposal_response",
      "description": "git commit proposal response"
    },
    {
      "name": "ai_effort_level_changed",
      "description": "ai effort level changed"
    },
    {
      "name": "ai_thinking_mode_changed",
      "description": "ai thinking mode changed"
    },
    {
      "name": "voice_session_started",
      "description": "voice session started"
    },
    {
      "name": "voice_prompt_submitted",
      "description": "voice prompt submitted"
    },
    {
      "name": "mobile_ai_message_sent",
      "description": "mobile ai message sent"
    },
    {
      "name": "mobile_session_created",
      "description": "mobile session created"
    },
    {
      "name": "mobile_ask_user_question_response",
      "description": "mobile ask user question response"
    },
    {
      "name": "mobile_tool_permission_response",
      "description": "mobile tool permission response"
    },
    {
      "name": "mobile_exit_plan_mode_response",
      "description": "mobile exit plan mode response"
    },
    {
      "name": "mobile_git_commit_response",
      "description": "mobile git commit response"
    },
    {
      "name": "mobile_session_load_error",
      "description": "mobile session load error",
      "properties": {
        "detail": {
          "type": "string",
          "privacy": {
            "piiClass": "prohibited"
          }
        }
      }
    },
    {
      "name": "mobile_sync_error",
      "description": "mobile sync error"
    }
  ],
  "traits": {
    "nimbalyst_version": {
      "type": "string"
    },
    "cpu_arch": {
      "type": "string"
    },
    "release_channel": {
      "type": "string",
      "values": [
        "stable",
        "alpha"
      ]
    },
    "build_type": {
      "type": "string",
      "values": [
        "dev",
        "official",
        "local"
      ]
    },
    "user_role": {
      "type": "string",
      "values": [
        "developer",
        "product_manager",
        "designer",
        "writer",
        "researcher",
        "marketing",
        "sales",
        "finance",
        "student",
        "hobbyist",
        "other"
      ]
    },
    "referral_source": {
      "type": "string",
      "values": [
        "search",
        "social",
        "friend",
        "ai",
        "ad",
        "youtube",
        "github",
        "course_training",
        "podcast",
        "newsletter_article",
        "other"
      ]
    },
    "first_seen_version": {
      "type": "string"
    },
    "has_ios_signin": {
      "type": "boolean"
    },
    "is_dev_user": {
      "type": "boolean"
    },
    "developer_mode": {
      "type": "boolean"
    }
  }
};

// Preserved as data because the CLI does not expose the report helpers.
// Independently checked against the dashboard and analytics-query contracts.
export const insights = [
  {
    "id": "nimbalyst_active_users",
    "name": "DAU and WAU",
    "query": {
      "v": "analytics.1",
      "kind": "active_users",
      "active": {
        "event": "daily_active"
      },
      "windows": [
        "dau",
        "wau"
      ],
      "filters": {
        "segment": "not_internal"
      }
    }
  },
  {
    "id": "nimbalyst_weekly_retention",
    "name": "Weekly retention by platform",
    "query": {
      "v": "analytics.1",
      "kind": "retention",
      "start": {
        "event": "user_created"
      },
      "return": {
        "event": "daily_active"
      },
      "unit": "week",
      "periods": 12,
      "mode": "on",
      "breakdown": {
        "by": "column",
        "column": "platform"
      },
      "filters": {
        "segment": "not_internal"
      }
    }
  },
  {
    "id": "nimbalyst_onboarding",
    "name": "Onboarding to first AI session",
    "query": {
      "v": "analytics.1",
      "kind": "funnel",
      "order": "ordered",
      "window": {
        "value": 30,
        "unit": "day"
      },
      "steps": [
        {
          "event": "first_launch_claude_check"
        },
        {
          "event": "trust_dialog_saved"
        },
        {
          "event": "onboarding_completed"
        },
        {
          "event": "file_created"
        },
        {
          "event": "create_ai_session"
        }
      ],
      "filters": {
        "segment": "not_internal"
      }
    }
  },
  {
    "id": "nimbalyst_errors",
    "name": "Error counts by event type",
    "query": {
      "v": "analytics.1",
      "kind": "trend",
      "interval": "day",
      "filters": {
        "segment": "not_internal"
      },
      "series": [
        {
          "event": "uncaught_error",
          "measure": "count",
          "label": "uncaught_error"
        },
        {
          "event": "known_error",
          "measure": "count",
          "label": "known_error"
        },
        {
          "event": "database_error",
          "measure": "count",
          "label": "database_error"
        },
        {
          "event": "file_save_failed",
          "measure": "count",
          "label": "file_save_failed"
        },
        {
          "event": "ai_request_failed",
          "measure": "count",
          "label": "ai_request_failed"
        },
        {
          "event": "update_error",
          "measure": "count",
          "label": "update_error"
        },
        {
          "event": "mobile_session_load_error",
          "measure": "count",
          "label": "mobile_session_load_error"
        },
        {
          "event": "mobile_sync_error",
          "measure": "count",
          "label": "mobile_sync_error"
        }
      ]
    }
  },
  {
    "id": "extension_weekly_activity",
    "name": "Weekly extension activity",
    "query": {
      "v": "analytics.1",
      "kind": "trend",
      "interval": "week",
      "filters": {
        "segment": "not_internal"
      },
      "series": [
        {
          "event": "extension_marketplace_viewed",
          "measure": "count",
          "label": "extension_marketplace_viewed"
        },
        {
          "event": "extension_marketplace_installed",
          "measure": "count",
          "label": "extension_marketplace_installed"
        },
        {
          "event": "extension_marketplace_uninstalled",
          "measure": "count",
          "label": "extension_marketplace_uninstalled"
        },
        {
          "event": "extension_marketplace_updated",
          "measure": "count",
          "label": "extension_marketplace_updated"
        },
        {
          "event": "extension_toggled",
          "measure": "count",
          "label": "extension_toggled"
        },
        {
          "event": "extension_claude_plugin_toggled",
          "measure": "count",
          "label": "extension_claude_plugin_toggled"
        },
        {
          "event": "extension_panel_toggled",
          "measure": "count",
          "label": "extension_panel_toggled"
        }
      ]
    }
  }
];

export const dashboards = [
  {
    "v": 0,
    "id": "nimbalyst_usage",
    "name": "Nimbalyst Usage",
    "filters": {
      "range": {
        "preset": "90d"
      },
      "segment": "not_internal"
    },
    "tiles": [
      {
        "id": "new_users",
        "kind": "trend",
        "x": 0,
        "y": 0,
        "w": 6,
        "h": 3,
        "title": "New daily users",
        "query": {
          "v": "analytics.1",
          "kind": "trend",
          "interval": "day",
          "series": [
            {
              "event": "user_created",
              "measure": "unique_users"
            }
          ]
        },
        "show": "line"
      },
      {
        "id": "active_users",
        "kind": "insight",
        "x": 6,
        "y": 0,
        "w": 6,
        "h": 3,
        "title": "DAU and WAU",
        "insight": "nimbalyst_active_users"
      },
      {
        "id": "retention",
        "kind": "insight",
        "x": 0,
        "y": 3,
        "w": 12,
        "h": 4,
        "title": "Weekly retention by platform",
        "insight": "nimbalyst_weekly_retention"
      },
      {
        "id": "onboarding",
        "kind": "insight",
        "x": 0,
        "y": 7,
        "w": 12,
        "h": 4,
        "title": "Onboarding funnel",
        "insight": "nimbalyst_onboarding"
      },
      {
        "id": "editors",
        "kind": "trend",
        "x": 0,
        "y": 11,
        "w": 6,
        "h": 4,
        "title": "Editor types",
        "query": {
          "v": "analytics.1",
          "kind": "trend",
          "interval": "week",
          "series": [
            {
              "event": "editor_type_opened",
              "measure": "count"
            }
          ],
          "breakdown": {
            "by": "property",
            "property": "editorCategory"
          }
        },
        "show": "bars"
      },
      {
        "id": "errors",
        "kind": "insight",
        "x": 6,
        "y": 11,
        "w": 6,
        "h": 4,
        "title": "Errors by event type",
        "insight": "nimbalyst_errors"
      }
    ]
  },
  {
    "v": 0,
    "id": "extension_usage",
    "name": "Extension Usage",
    "filters": {
      "range": {
        "preset": "90d"
      },
      "segment": "not_internal"
    },
    "tiles": [
      {
        "id": "installs_extension",
        "kind": "trend",
        "x": 0,
        "y": 0,
        "w": 6,
        "h": 4,
        "title": "Installs by extension",
        "query": {
          "v": "analytics.1",
          "kind": "trend",
          "interval": "week",
          "series": [
            {
              "event": "extension_marketplace_installed",
              "measure": "count"
            }
          ],
          "breakdown": {
            "by": "property",
            "property": "extensionId"
          }
        },
        "show": "bars"
      },
      {
        "id": "installs_source",
        "kind": "trend",
        "x": 6,
        "y": 0,
        "w": 6,
        "h": 4,
        "title": "Installs by source",
        "query": {
          "v": "analytics.1",
          "kind": "trend",
          "interval": "week",
          "series": [
            {
              "event": "extension_marketplace_installed",
              "measure": "count"
            }
          ],
          "breakdown": {
            "by": "property",
            "property": "source"
          }
        },
        "show": "bars"
      },
      {
        "id": "weekly_activity",
        "kind": "insight",
        "x": 0,
        "y": 4,
        "w": 12,
        "h": 4,
        "title": "Weekly extension activity",
        "insight": "extension_weekly_activity"
      }
    ]
  }
];
