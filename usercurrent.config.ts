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
// Mirrors the live console-owned (owner: ui) insights and Nimbalyst Usage
// dashboard (obj_s79sb7xxbc0wand4j0bfn3hk, revision 4, 2026-12-07). The
// console copy is authoritative; edit there, then update this mirror.
// Desktop insights filter on the event property is_dev_user=false instead of
// the not_internal segment: segment-filtered reports returned 0 because the
// segment's first membership snapshot postdates its Dec 7 publish.
// extension_weekly_activity and extension_usage are not live.
export const insights = [
  {
    "id": "nimbalyst_active_users",
    "name": "Active desktop installs (DAU, WAU)",
    "query": {
      "v": "analytics.1",
      "kind": "active_users",
      "active": {
        "events": [
          {
            "event": "daily_active"
          },
          {
            "event": "user_created"
          },
          {
            "event": "editor_type_opened"
          },
          {
            "event": "ai_message_sent"
          },
          {
            "event": "file_created"
          },
          {
            "event": "tracker_item_mutated"
          },
          {
            "event": "collab_document_first_edited"
          }
        ]
      },
      "windows": [
        "dau",
        "wau"
      ],
      "filters": {
        "where": [
          {
            "property": "is_dev_user",
            "type": "boolean",
            "op": "eq",
            "value": false
          }
        ]
      }
    }
  },
  {
    "id": "nimbalyst_weekly_retention",
    "name": "New-install cohorts: meaningful work W0-W4",
    "query": {
      "v": "analytics.1",
      "kind": "retention",
      "start": {
        "event": "user_created"
      },
      "return": {
        "events": [
          {
            "event": "ai_message_sent"
          },
          {
            "event": "file_created"
          },
          {
            "event": "tracker_item_mutated"
          },
          {
            "event": "collab_document_first_edited"
          }
        ]
      },
      "unit": "week",
      "periods": 4,
      "mode": "on",
      "filters": {
        "where": [
          {
            "property": "is_dev_user",
            "type": "boolean",
            "op": "eq",
            "value": false
          }
        ]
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
        "where": [
          {
            "property": "is_dev_user",
            "type": "boolean",
            "op": "eq",
            "value": false
          }
        ]
      }
    }
  },
  {
    "id": "nimbalyst_errors",
    "name": "Installs affected by reported failures",
    "query": {
      "v": "analytics.1",
      "kind": "trend",
      "interval": "week",
      "filters": {
        "where": [
          {
            "property": "is_dev_user",
            "type": "boolean",
            "op": "eq",
            "value": false
          }
        ]
      },
      "series": [
        {
          "events": [
            {
              "event": "uncaught_error"
            },
            {
              "event": "known_error"
            },
            {
              "event": "database_error"
            },
            {
              "event": "file_save_failed"
            },
            {
              "event": "ai_request_failed"
            },
            {
              "event": "update_error"
            }
          ],
          "measure": "unique_users",
          "label": "Any reported failure"
        },
        {
          "event": "update_error",
          "measure": "unique_users",
          "label": "update_error"
        },
        {
          "event": "database_error",
          "measure": "unique_users",
          "label": "database_error"
        },
        {
          "event": "ai_request_failed",
          "measure": "unique_users",
          "label": "ai_request_failed"
        },
        {
          "event": "known_error",
          "measure": "unique_users",
          "label": "known_error"
        },
        {
          "event": "uncaught_error",
          "measure": "unique_users",
          "label": "uncaught_error"
        },
        {
          "event": "file_save_failed",
          "measure": "unique_users",
          "label": "file_save_failed"
        },
        {
          "event": "ai_message_sent",
          "measure": "unique_users",
          "label": "Attempted AI (denominator)"
        },
        {
          "events": [
            {
              "event": "daily_active"
            },
            {
              "event": "user_created"
            },
            {
              "event": "editor_type_opened"
            },
            {
              "event": "ai_message_sent"
            },
            {
              "event": "file_created"
            },
            {
              "event": "tracker_item_mutated"
            },
            {
              "event": "collab_document_first_edited"
            },
            {
              "event": "uncaught_error"
            },
            {
              "event": "known_error"
            },
            {
              "event": "database_error"
            },
            {
              "event": "file_save_failed"
            },
            {
              "event": "ai_request_failed"
            },
            {
              "event": "update_error"
            }
          ],
          "measure": "unique_users",
          "label": "Any observed activity (denominator)"
        }
      ]
    }
  },
  {
    "id": "desktop_feature_reach",
    "name": "Weekly feature reach (installs)",
    "query": {
      "v": "analytics.1",
      "kind": "trend",
      "interval": "week",
      "filters": {
        "where": [
          {
            "property": "is_dev_user",
            "type": "boolean",
            "op": "eq",
            "value": false
          }
        ]
      },
      "series": [
        {
          "event": "ai_message_sent",
          "measure": "unique_users",
          "label": "Sent an AI message"
        },
        {
          "event": "editor_type_opened",
          "measure": "unique_users",
          "label": "Opened an editor"
        },
        {
          "event": "tracker_item_mutated",
          "measure": "unique_users",
          "label": "Changed a tracker item"
        },
        {
          "event": "file_created",
          "measure": "unique_users",
          "label": "Created a file"
        },
        {
          "event": "collab_document_first_edited",
          "measure": "unique_users",
          "label": "First edit to a shared doc"
        },
        {
          "event": "extension_marketplace_installed",
          "measure": "unique_users",
          "label": "Installed an extension"
        },
        {
          "event": "voice_session_started",
          "measure": "unique_users",
          "label": "Started voice"
        }
      ]
    }
  },
  {
    "id": "desktop_meaningful_work",
    "name": "Installs doing meaningful work",
    "query": {
      "v": "analytics.1",
      "kind": "trend",
      "interval": "week",
      "filters": {
        "where": [
          {
            "property": "is_dev_user",
            "type": "boolean",
            "op": "eq",
            "value": false
          }
        ]
      },
      "series": [
        {
          "events": [
            {
              "event": "ai_message_sent"
            },
            {
              "event": "file_created"
            },
            {
              "event": "tracker_item_mutated"
            },
            {
              "event": "collab_document_first_edited"
            }
          ],
          "measure": "unique_users",
          "label": "Did meaningful work"
        },
        {
          "events": [
            {
              "event": "daily_active"
            },
            {
              "event": "user_created"
            },
            {
              "event": "editor_type_opened"
            },
            {
              "event": "ai_message_sent"
            },
            {
              "event": "file_created"
            },
            {
              "event": "tracker_item_mutated"
            },
            {
              "event": "collab_document_first_edited"
            }
          ],
          "measure": "unique_users",
          "label": "Any observed activity"
        }
      ]
    }
  },
  {
    "id": "marketing_landing_to_download",
    "name": "Website landing to download click",
    "query": {
      "v": "analytics.1",
      "kind": "funnel",
      "order": "ordered",
      "window": {
        "value": 1,
        "unit": "day"
      },
      "steps": [
        {
          "event": "marketing_landing_viewed",
          "where": [
            {
              "property": "surface",
              "type": "string",
              "op": "eq",
              "value": "marketing_website"
            }
          ]
        },
        {
          "event": "download_click",
          "where": [
            {
              "property": "surface",
              "type": "string",
              "op": "eq",
              "value": "marketing_website"
            }
          ]
        }
      ],
      "breakdown": {
        "by": "property",
        "property": "channel"
      }
    }
  },
  {
    "id": "console_invite_to_first_open",
    "name": "Console invite landing to first open",
    "query": {
      "v": "analytics.1",
      "kind": "funnel",
      "order": "ordered",
      "window": {
        "value": 1,
        "unit": "day"
      },
      "steps": [
        {
          "event": "invite_landing_viewed",
          "where": [
            {
              "property": "surface",
              "type": "string",
              "op": "eq",
              "value": "web_console"
            }
          ]
        },
        {
          "event": "invite_first_open",
          "where": [
            {
              "property": "surface",
              "type": "string",
              "op": "eq",
              "value": "web_console"
            }
          ]
        }
      ]
    }
  },
  {
    "id": "console_invite_failures",
    "name": "Unrecovered invite landing failures",
    "query": {
      "v": "analytics.1",
      "kind": "trend",
      "interval": "week",
      "series": [
        {
          "event": "invite_landing_failed",
          "measure": "unique_users",
          "label": "Unrecovered invite landing failures",
          "where": [
            {
              "property": "surface",
              "type": "string",
              "op": "eq",
              "value": "web_console"
            },
            {
              "property": "recovered",
              "type": "boolean",
              "op": "eq",
              "value": false
            }
          ]
        }
      ],
      "breakdown": {
        "by": "property",
        "property": "reason"
      }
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
    "description": "Weekly product review: feature reach, activation, cohorts, reliability, plus website and console funnels.",
    "filters": {
      "range": {
        "preset": "90d"
      }
    },
    "tiles": [
      {
        "id": "population",
        "kind": "text",
        "x": 0,
        "y": 0,
        "w": 12,
        "h": 2,
        "title": "Population",
        "text": "Desktop tiles count distinct installs on official builds (event property is_dev_user=false). The not_internal segment is not applied: its first membership snapshot postdates its Dec 7 publish, so segment-filtered reports returned 0 instead of an unavailable state. UserCurrent desktop data starts Dec 5, 2026. Website and console tiles count browser visitors by surface and are never added to desktop denominators. Counts under a few hundred are directional."
      },
      {
        "id": "active_users",
        "kind": "insight",
        "x": 0,
        "y": 2,
        "w": 6,
        "h": 4,
        "title": "Active desktop installs",
        "insight": "nimbalyst_active_users"
      },
      {
        "id": "meaningful_work",
        "kind": "insight",
        "x": 6,
        "y": 2,
        "w": 6,
        "h": 4,
        "title": "Installs doing meaningful work",
        "insight": "desktop_meaningful_work",
        "show": "bars"
      },
      {
        "id": "feature_reach",
        "kind": "insight",
        "x": 0,
        "y": 6,
        "w": 12,
        "h": 4,
        "title": "Weekly feature reach (installs)",
        "insight": "desktop_feature_reach",
        "show": "bars"
      },
      {
        "id": "retention",
        "kind": "insight",
        "x": 0,
        "y": 10,
        "w": 12,
        "h": 4,
        "title": "New-install cohorts: meaningful work W0-W4",
        "insight": "nimbalyst_weekly_retention"
      },
      {
        "id": "retention_note",
        "kind": "text",
        "x": 0,
        "y": 14,
        "w": 12,
        "h": 1,
        "title": "Reading cohorts",
        "text": "W0 is the rest of the install's calendar week (UTC), not seven elapsed days; W1-W4 are the following calendar weeks. The dashboard range must be 90d for older cohorts to show a completed W4. Use per-cohort cells, not the headline average: weeks in progress can show 0 and be averaged in."
      },
      {
        "id": "errors",
        "kind": "insight",
        "x": 0,
        "y": 15,
        "w": 12,
        "h": 4,
        "title": "Installs affected by reported failures",
        "insight": "nimbalyst_errors",
        "show": "bars"
      },
      {
        "id": "onboarding",
        "kind": "insight",
        "x": 0,
        "y": 19,
        "w": 12,
        "h": 4,
        "title": "Onboarding funnel",
        "insight": "nimbalyst_onboarding"
      },
      {
        "id": "marketing_funnel",
        "kind": "insight",
        "x": 0,
        "y": 23,
        "w": 6,
        "h": 4,
        "title": "Website landing to download click",
        "insight": "marketing_landing_to_download"
      },
      {
        "id": "console_funnel",
        "kind": "insight",
        "x": 6,
        "y": 23,
        "w": 6,
        "h": 4,
        "title": "Console invite landing to first open",
        "insight": "console_invite_to_first_open"
      },
      {
        "id": "console_failures",
        "kind": "insight",
        "x": 6,
        "y": 27,
        "w": 6,
        "h": 3,
        "title": "Unrecovered invite landing failures",
        "insight": "console_invite_failures",
        "show": "bars"
      },
      {
        "id": "web_note",
        "kind": "text",
        "x": 0,
        "y": 27,
        "w": 6,
        "h": 3,
        "title": "Website and console status",
        "text": "As of Dec 7, 2026 no marketing_landing_viewed, download_click or invite_* events have been received in this project. Zeros here mean not yet received, not measured zero. Website download intent and desktop first launch have no verified join; read them separately."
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
