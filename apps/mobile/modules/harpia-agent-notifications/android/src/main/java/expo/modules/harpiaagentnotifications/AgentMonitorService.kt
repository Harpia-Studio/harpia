package expo.modules.harpiaagentnotifications

import android.app.Notification
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.ProcessLifecycleOwner

private enum class MonitorSyncAction {
  UPDATE_NOTIFICATION,
  WAIT_FOR_PENDING_START,
  START_SERVICE,
  SKIP_BACKGROUND
}

private data class MonitorStartTransition(
  val shouldStop: Boolean,
  val runningChangedTo: Boolean?,
  val updatedNotification: Notification?
)

class AgentMonitorStopReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    AgentMonitorService.stopFromUser(context)
  }
}

/**
 * Lightweight remoteMessaging foreground service that keeps direct (LAN/Tailscale)
 * WebSocket connections alive in the background so local alerts arrive without FCM,
 * and surfaces live agent progress in the notification shade / Android 16 Live Updates.
 */
class AgentMonitorService : Service() {
  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    AgentNotifications.ensureChannels(this)
    val initialNotification = synchronized(lock) {
      currentNotification ?: buildIdleNotification(this, currentScheme)
    }
    val promoted = startForegroundCompat(initialNotification)
    val transition = finishStartCommand(
      promoted = promoted,
      isStopAction = intent?.action == ACTION_STOP,
      initialNotification = initialNotification
    )
    if (transition.shouldStop) {
      if (promoted) {
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
      }
      stopSelf(startId)
    } else if (transition.updatedNotification != null) {
      getSystemService(NotificationManager::class.java)
        .notify(MONITOR_NOTIFICATION_ID, transition.updatedNotification)
    }
    transition.runningChangedTo?.let { onRunningChangedListener?.invoke(it) }
    return START_NOT_STICKY
  }

  override fun onDestroy() {
    val wasRunning = synchronized(lock) {
      startPending = false
      val previous = running
      running = false
      previous
    }
    if (wasRunning) {
      onRunningChangedListener?.invoke(false)
    }
    super.onDestroy()
  }

  override fun onTaskRemoved(rootIntent: Intent?) {
    val wasRunning = synchronized(lock) {
      desiredRunning = false
      startPending = false
      currentNotification = null
      val previous = running
      running = false
      previous
    }
    if (wasRunning) {
      onRunningChangedListener?.invoke(false)
    }
    stopSelf()
    super.onTaskRemoved(rootIntent)
  }

  private fun startForegroundCompat(notification: Notification): Boolean {
    val serviceType =
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
        ServiceInfo.FOREGROUND_SERVICE_TYPE_REMOTE_MESSAGING
      } else {
        0
      }
    return try {
      ServiceCompat.startForeground(this, MONITOR_NOTIFICATION_ID, notification, serviceType)
      true
    } catch (_: SecurityException) {
      false
    } catch (_: IllegalStateException) {
      false
    }
  }

  companion object {
    internal const val MONITOR_NOTIFICATION_ID = 73002
    private const val ACTION_STOP = "expo.modules.harpiaagentnotifications.ACTION_STOP_MONITOR"

    private val lock = Any()
    @Volatile private var running = false
    private var desiredRunning = false
    private var startPending = false
    @Volatile private var currentScheme: String = "harpia"
    @Volatile private var currentNotification: Notification? = null
    @Volatile internal var onPausedListener: (() -> Unit)? = null
    @Volatile internal var onRunningChangedListener: ((Boolean) -> Unit)? = null

    fun isRunning(): Boolean = running

    fun stopFromUser(context: Context) {
      stop(context)
      onPausedListener?.invoke()
    }

    fun stop(context: Context) {
      var stopNow = false
      var cancelNotification = false
      var becameStopped = false
      synchronized(lock) {
        desiredRunning = false
        currentNotification = null
        if (!startPending) {
          stopNow = running
          cancelNotification = true
          if (running) {
            running = false
            becameStopped = true
          }
        }
      }
      if (stopNow) {
        stopServiceSafe(context)
      }
      if (cancelNotification) {
        context.getSystemService(NotificationManager::class.java).cancel(MONITOR_NOTIFICATION_ID)
      }
      if (becameStopped) {
        onRunningChangedListener?.invoke(false)
      }
    }

    fun sync(
      context: Context,
      scheme: String,
      enabled: Boolean,
      data: Map<String, String>
    ): Boolean = if (!enabled || !NotificationManagerCompat.from(context).areNotificationsEnabled()) {
      stop(context)
      false
    } else {
      syncEnabled(context, scheme, data)
    }

    private fun finishStartCommand(
      promoted: Boolean,
      isStopAction: Boolean,
      initialNotification: Notification
    ): MonitorStartTransition = synchronized(lock) {
      startPending = false
      val stay = promoted && desiredRunning && !isStopAction
      if (stay) {
        val changed = if (running) null else true
        running = true
        val latest = currentNotification?.takeIf { it !== initialNotification }
        MonitorStartTransition(
          shouldStop = false,
          runningChangedTo = changed,
          updatedNotification = latest
        )
      } else {
        if (!promoted || isStopAction) {
          desiredRunning = false
        }
        val changed = if (running) false else null
        running = false
        MonitorStartTransition(
          shouldStop = true,
          runningChangedTo = changed,
          updatedNotification = null
        )
      }
    }

    private fun syncEnabled(
      context: Context,
      scheme: String,
      data: Map<String, String>
    ): Boolean {
      AgentNotifications.ensureChannels(context)
      val active = data["active"] == "true"
      val notification = if (active || data.containsKey("activity_line_0")) {
        buildActivityNotification(context, scheme, data, active)
      } else {
        buildIdleNotification(context, scheme, data["activity_body"])
      }
      val action = synchronized(lock) {
        currentScheme = scheme
        currentNotification = notification
        desiredRunning = true
        resolveSyncAction()
      }
      return when (action) {
        MonitorSyncAction.UPDATE_NOTIFICATION -> {
          context.getSystemService(NotificationManager::class.java)
            .notify(MONITOR_NOTIFICATION_ID, notification)
          true
        }
        MonitorSyncAction.WAIT_FOR_PENDING_START -> true
        MonitorSyncAction.START_SERVICE -> startMonitorService(context)
        MonitorSyncAction.SKIP_BACKGROUND -> false
      }
    }

    private fun resolveSyncAction(): MonitorSyncAction = when {
      running -> MonitorSyncAction.UPDATE_NOTIFICATION
      startPending -> MonitorSyncAction.WAIT_FOR_PENDING_START
      ProcessLifecycleOwner.get().lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED) -> {
        startPending = true
        MonitorSyncAction.START_SERVICE
      }
      else -> {
        desiredRunning = false
        MonitorSyncAction.SKIP_BACKGROUND
      }
    }

    private fun startMonitorService(context: Context): Boolean = try {
      ContextCompat.startForegroundService(
        context,
        Intent(context, AgentMonitorService::class.java)
      )
      true
    } catch (_: SecurityException) {
      clearPendingStart()
      false
    } catch (_: IllegalStateException) {
      clearPendingStart()
      false
    }

    private fun stopServiceSafe(context: Context) {
      try {
        context.stopService(Intent(context, AgentMonitorService::class.java))
      } catch (_: SecurityException) {
        // Ignore if service cannot be stopped in the current process state.
      } catch (_: IllegalStateException) {
        // Ignore if service was not running.
      }
    }

    private fun clearPendingStart() {
      synchronized(lock) {
        startPending = false
        desiredRunning = false
      }
    }

    private fun stopActionIntent(context: Context): PendingIntent = PendingIntent.getBroadcast(
      context,
      MONITOR_NOTIFICATION_ID,
      Intent(context, AgentMonitorStopReceiver::class.java),
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    )

    private fun buildIdleNotification(
      context: Context,
      scheme: String,
      subtitle: String? = null
    ): Notification {
      val openApp = AgentNotifications.buildContentIntent(
        context,
        scheme,
        "/",
        MONITOR_NOTIFICATION_ID
      )
      val body = subtitle?.takeIf { it.isNotBlank() }?.take(200)
        ?: "Listening for approvals, questions, and finished turns"
      return AgentNotifications.baseActivityBuilder(context)
        .setOngoing(true)
        .setOnlyAlertOnce(true)
        .setSilent(true)
        .setColorized(false)
        .setRequestPromotedOngoing(false)
        .setContentTitle("Harpia connected")
        .setContentText(body)
        .setContentIntent(openApp)
        .addAction(0, "Pause", stopActionIntent(context))
        .build()
    }

    private fun buildActivityNotification(
      context: Context,
      scheme: String,
      data: Map<String, String>,
      active: Boolean
    ): Notification {
      val presentation = ActivityPresentation(data, active)
      val openThread = AgentNotifications.buildContentIntent(
        context,
        scheme,
        data["activity_path"],
        MONITOR_NOTIFICATION_ID
      )
      val promote = active
      val builder = AgentNotifications.baseActivityBuilder(context)
        .setOngoing(true)
        .setOnlyAlertOnce(true)
        .setSilent(true)
        .setColorized(false)
        .setRequestPromotedOngoing(promote)
        .setShortCriticalText(if (promote) presentation.chip else null)
        .setContentIntent(openThread)
      presentation.applyTo(builder, context)
      val action = presentation.action
      if (action != null && openThread != null) {
        builder.addAction(0, action, openThread)
      }
      builder.addAction(0, "Pause", stopActionIntent(context))
      return builder.build()
    }
  }
}
