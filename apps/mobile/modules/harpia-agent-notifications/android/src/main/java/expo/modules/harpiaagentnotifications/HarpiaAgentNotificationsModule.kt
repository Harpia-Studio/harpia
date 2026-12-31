package expo.modules.harpiaagentnotifications

import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.PowerManager
import android.provider.Settings
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.modules.ModuleDefinitionBuilder

class HarpiaAgentNotificationsModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("HarpiaAgentNotifications")
    Events("onMonitorPaused", "onMonitorRunningChanged", "onNotificationReply")
    defineLifecycle()
    defineAlertFunctions()
    defineMonitorFunctions()
  }

  private fun ModuleDefinitionBuilder.defineLifecycle() {
    OnCreate {
      AgentMonitorService.onRunningChangedListener = { running ->
        sendEvent("onMonitorRunningChanged", mapOf("running" to running))
      }
    }

    OnStartObserving("onMonitorPaused") {
      AgentMonitorService.setOnPausedListener {
        sendEvent("onMonitorPaused", emptyMap<String, Any>())
      }
    }

    OnStopObserving("onMonitorPaused") {
      AgentMonitorService.setOnPausedListener(null)
    }

    OnStartObserving("onNotificationReply") {
      AgentNotifications.setNotificationReplyListener { reply ->
        sendEvent("onNotificationReply", replyEventMap(reply))
      }
    }

    OnStopObserving("onNotificationReply") {
      AgentNotifications.setNotificationReplyListener(null)
    }

    OnDestroy {
      AgentMonitorService.setOnPausedListener(null)
      AgentMonitorService.onRunningChangedListener = null
      AgentNotifications.setNotificationReplyListener(null)
      AgentNotifications.stopSoundPreview()
    }
  }

  private fun ModuleDefinitionBuilder.defineAlertFunctions() {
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

    Function("configureAlertAudio") { soundId: String, vibrationEnabled: Boolean ->
      appContext.reactContext?.let {
        AgentNotifications.configureAlertAudio(it, soundId, vibrationEnabled)
      }
    }

    Function("playSoundPreview") { soundId: String, soundKind: String ->
      appContext.reactContext?.let {
        AgentNotifications.playSoundPreview(it, soundId, soundKind)
      } ?: false
    }

    Function("stopSoundPreview") {
      AgentNotifications.stopSoundPreview()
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
      appContext.reactContext?.let { context ->
        AgentNotifications.postLocalAlert(
          context,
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

    Function("postLocalAlertPayload") { scheme: String, payload: Map<String, Any?> ->
      appContext.reactContext?.let { context ->
        AgentNotifications.postLocalAlert(context, scheme, parseLocalAlert(payload))
      } ?: false
    }

    Function("cancelLocalAlert") { alertKey: String ->
      appContext.reactContext?.let { AgentNotifications.cancelLocalAlert(it, alertKey) }
    }

    Function("cancelAllLocalAlerts") {
      appContext.reactContext?.let { AgentNotifications.cancelAllLocalAlerts(it) }
    }

    Function("peekPendingNotificationReplies") {
      appContext.reactContext?.let { context ->
        AgentNotifications.peekPendingNotificationReplies(context).map(::replyEventMap)
      } ?: emptyList<Map<String, String>>()
    }

    Function("acknowledgePendingNotificationReply") { replyId: String ->
      appContext.reactContext?.let { context ->
        AgentNotifications.acknowledgePendingNotificationReply(context, replyId)
      } ?: false
    }

    Function("consumePendingNotificationReplies") {
      appContext.reactContext?.let { context ->
        AgentNotifications.consumePendingNotificationReplies(context).map(::replyEventMap)
      } ?: emptyList<Map<String, String>>()
    }
  }

  private fun ModuleDefinitionBuilder.defineMonitorFunctions() {
    Function("hasPendingMonitorPaused") {
      appContext.reactContext?.let { AgentMonitorService.hasPendingMonitorPaused(it) } ?: false
    }

    Function("consumePendingMonitorPaused") {
      appContext.reactContext?.let { AgentMonitorService.consumePendingMonitorPaused(it) } ?: false
    }

    Function("updateLocalMonitor") { scheme: String, enabled: Boolean, data: Map<String, String> ->
      appContext.reactContext?.let {
        AgentMonitorService.sync(it, scheme, enabled, data)
      } ?: false
    }

    Function("isLocalMonitorRunning") {
      AgentMonitorService.isRunning()
    }

    Function("isIgnoringBatteryOptimizations") {
      isIgnoringBatteryOptimizations(appContext.reactContext)
    }

    Function("openBatteryOptimizationSettings") {
      openBatteryOptimizationSettings(appContext.reactContext)
    }

    Function("openLiveUpdateSettings") {
      openLiveUpdateSettings(appContext.reactContext)
    }
  }

  private fun parseLocalAlert(payload: Map<String, Any?>): AgentNotifications.LocalAlert =
    AgentNotifications.LocalAlert(
      alertKey = (payload["alertKey"] as? String).orEmpty(),
      title = (payload["title"] as? String).orEmpty(),
      body = (payload["body"] as? String).orEmpty(),
      path = payload["path"] as? String,
      actionLabel = payload["actionLabel"] as? String,
      bypassOnScreenCheck = payload["bypassOnScreenCheck"] == true,
      soundKind = (payload["soundKind"] as? String) ?: "input",
      soundId = payload["soundId"] as? String,
      vibrationEnabled = payload["vibrationEnabled"] as? Boolean,
      replyEnvironmentId = payload["replyEnvironmentId"] as? String,
      replyThreadId = payload["replyThreadId"] as? String,
      replyLabel = payload["replyLabel"] as? String,
      replyHint = payload["replyHint"] as? String
    )

  private fun replyEventMap(
    reply: AgentNotifications.PendingNotificationReply
  ): Map<String, String> = mapOf(
    "replyId" to reply.replyId,
    "environmentId" to reply.environmentId,
    "threadId" to reply.threadId,
    "text" to reply.text,
    "alertKey" to reply.alertKey
  )

  private fun isIgnoringBatteryOptimizations(context: Context?): Boolean =
    if (context == null || Build.VERSION.SDK_INT < Build.VERSION_CODES.M) {
      true
    } else {
      context.getSystemService(PowerManager::class.java)
        ?.isIgnoringBatteryOptimizations(context.packageName)
        ?: false
    }

  private fun openBatteryOptimizationSettings(context: Context?): Boolean =
    if (context == null) {
      false
    } else {
      val primary = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
        Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS)
          .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      } else {
        null
      }
      val fallback = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS)
        .setData(Uri.fromParts("package", context.packageName, null))
        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      (primary != null && tryStartActivity(context, primary)) ||
        tryStartActivity(context, fallback)
    }

  private fun openLiveUpdateSettings(context: Context?): Boolean =
    if (context == null || Build.VERSION.SDK_INT < 36) {
      false
    } else {
      tryStartActivity(
        context,
        Intent(Settings.ACTION_APP_NOTIFICATION_PROMOTION_SETTINGS)
          .putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName)
          .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      )
    }

  private fun tryStartActivity(context: Context, intent: Intent): Boolean = try {
    context.startActivity(intent)
    true
  } catch (_: ActivityNotFoundException) {
    false
  } catch (_: SecurityException) {
    false
  }
}
