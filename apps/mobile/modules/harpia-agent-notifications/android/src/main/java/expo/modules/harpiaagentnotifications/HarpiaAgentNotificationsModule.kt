package expo.modules.harpiaagentnotifications

import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.os.Build
import android.provider.Settings
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class HarpiaAgentNotificationsModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("HarpiaAgentNotifications")

    Events("onMonitorPaused", "onMonitorRunningChanged")

    OnCreate {
      AgentMonitorService.onPausedListener = {
        sendEvent("onMonitorPaused", emptyMap<String, Any>())
      }
      AgentMonitorService.onRunningChangedListener = { running ->
        sendEvent("onMonitorRunningChanged", mapOf("running" to running))
      }
    }

    OnDestroy {
      AgentMonitorService.onPausedListener = null
      AgentMonitorService.onRunningChangedListener = null
    }

    Function("configure") {
        deviceId: String,
        userId: String,
        scheme: String,
        ongoingEnabled: Boolean
      ->
      appContext.reactContext?.let {
        AgentNotifications.configure(it, deviceId, userId, scheme, ongoingEnabled)
      }
    }

    Function("clear") {
      appContext.reactContext?.let { AgentNotifications.clear(it) }
    }

    Function("showShowcaseActivity") { scheme: String, data: Map<String, String> ->
      appContext.reactContext?.let { AgentNotifications.showcase(it, scheme, data) }
    }

    Function("setThreadOnScreen") { path: String? ->
      AgentNotifications.setThreadOnScreen(path)
    }

    Function("postLocalAlert") {
        scheme: String,
        alertKey: String,
        title: String,
        body: String,
        path: String?,
        actionLabel: String?,
        bypassOnScreenCheck: Boolean
      ->
      appContext.reactContext?.let {
        AgentNotifications.postLocalAlert(
          it,
          scheme,
          AgentNotifications.LocalAlert(
            alertKey = alertKey,
            title = title,
            body = body,
            path = path,
            actionLabel = actionLabel,
            bypassOnScreenCheck = bypassOnScreenCheck
          )
        )
      } ?: false
    }

    Function("cancelLocalAlert") { alertKey: String ->
      appContext.reactContext?.let { AgentNotifications.cancelLocalAlert(it, alertKey) }
    }

    Function("cancelAllLocalAlerts") {
      appContext.reactContext?.let { AgentNotifications.cancelAllLocalAlerts(it) }
    }

    Function("updateLocalMonitor") { scheme: String, enabled: Boolean, data: Map<String, String> ->
      appContext.reactContext?.let {
        AgentMonitorService.sync(it, scheme, enabled, data)
      } ?: false
    }

    Function("isLocalMonitorRunning") {
      AgentMonitorService.isRunning()
    }

    Function("openLiveUpdateSettings") {
      openLiveUpdateSettings(appContext.reactContext)
    }
  }

  private fun openLiveUpdateSettings(context: Context?): Boolean =
    if (context == null || Build.VERSION.SDK_INT < 36) {
      false
    } else {
      try {
        context.startActivity(
          Intent(Settings.ACTION_APP_NOTIFICATION_PROMOTION_SETTINGS)
            .putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        )
        true
      } catch (_: ActivityNotFoundException) {
        false
      }
    }
}
