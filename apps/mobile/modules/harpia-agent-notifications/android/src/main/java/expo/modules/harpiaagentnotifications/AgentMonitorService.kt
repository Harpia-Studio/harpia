package expo.modules.harpiaagentnotifications

import android.app.Application
import android.app.Notification
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.ProcessLifecycleOwner
import com.facebook.react.ReactApplication

private enum class MonitorSyncAction {
  UPDATE_NOTIFICATION,
  WAIT_FOR_PENDING_START,
  START_SERVICE,
  SKIP_BACKGROUND,
  SKIP_PENDING_PAUSE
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

class AgentMonitorBootReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    if (intent.action != Intent.ACTION_BOOT_COMPLETED) return
    AgentMonitorService.resumeIfPersisted(context)
  }
}

/**
 * Lightweight remoteMessaging foreground service that keeps direct (LAN/Tailscale)
 * WebSocket connections alive even after the user swipes Harpia out of Recents,
 * and surfaces live agent progress in the notification shade / Android 16 Live Updates.
 */
class AgentMonitorService : Service() {
  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    AgentNotifications.ensureChannels(this)
    val isBackgroundResume = intent == null || intent.action == ACTION_RESUME_BACKGROUND
    if (isBackgroundResume) {
      restoreDesiredStateFromPrefs(this)
    }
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
      transition.runningChangedTo?.let { onRunningChangedListener?.invoke(it) }
      return START_NOT_STICKY
    }
    if (transition.updatedNotification != null) {
      getSystemService(NotificationManager::class.java)
        .notify(MONITOR_NOTIFICATION_ID, transition.updatedNotification)
    }
    if (isBackgroundResume) {
      ensureReactHostStarted(application)
    }
    transition.runningChangedTo?.let { onRunningChangedListener?.invoke(it) }
    return START_STICKY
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
    // Keep the foreground service alive after the user swipes Harpia out of Recents
    // whenever background monitoring is enabled; stopping is explicit via Pause or Settings.
    val shouldStayAlive = synchronized(lock) {
      desiredRunning && NotificationManagerCompat.from(this).areNotificationsEnabled()
    }
    if (!shouldStayAlive) {
      stopSelf()
    }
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
    private const val MONITOR_STORE = "harpia-agent-monitor"
    private const val KEY_PERSISTED_ENABLED = "persisted_enabled"
    private const val KEY_PERSISTED_SCHEME = "persisted_scheme"
    private const val KEY_PENDING_USER_PAUSE = "pending_user_pause"
    private const val ACTION_STOP = "expo.modules.harpiaagentnotifications.ACTION_STOP_MONITOR"
    private const val ACTION_RESUME_BACKGROUND =
      "expo.modules.harpiaagentnotifications.ACTION_RESUME_MONITOR"

    private val lock = Any()
    @Volatile private var running = false
    private var desiredRunning = false
    private var startPending = false
    @Volatile private var currentScheme: String = "harpia"
    @Volatile private var currentNotification: Notification? = null
    private var onPausedListener: (() -> Unit)? = null
    @Volatile internal var onRunningChangedListener: ((Boolean) -> Unit)? = null

    fun isRunning(): Boolean = running

    internal fun setOnPausedListener(listener: (() -> Unit)?) {
      synchronized(lock) {
        onPausedListener = listener
      }
    }

    fun hasPendingMonitorPaused(context: Context): Boolean = synchronized(lock) {
      hasPendingUserPauseLocked(context)
    }

    fun consumePendingMonitorPaused(context: Context): Boolean = synchronized(lock) {
      val prefs = context.getSharedPreferences(MONITOR_STORE, Context.MODE_PRIVATE)
      val pending = prefs.getBoolean(KEY_PENDING_USER_PAUSE, false)
      if (pending) {
        prefs.edit().putBoolean(KEY_PENDING_USER_PAUSE, false).apply()
      }
      pending
    }

    fun stopFromUser(context: Context) {
      val listener = stopInternal(context, recordPendingPause = true)
      if (listener != null) {
        notifyPausedListener(listener)
      }
    }

    fun stop(context: Context) {
      stopInternal(context, recordPendingPause = false)
    }

    private fun stopInternal(
      context: Context,
      recordPendingPause: Boolean
    ): (() -> Unit)? {
      var stopNow = false
      var cancelNotification = false
      var becameStopped = false
      val pausedListener = synchronized(lock) {
        persistMonitorState(context, enabled = false, scheme = null)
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
        if (recordPendingPause) {
          persistPendingUserPause(context, true)
          onPausedListener
        } else {
          null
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
      return pausedListener
    }

    private fun notifyPausedListener(listener: () -> Unit) {
      try {
        listener.invoke()
      } catch (_: IllegalStateException) {
        // Pending user pause is already persisted so JS will consume it on next attach.
      } catch (_: IllegalArgumentException) {
        // Pending user pause is already persisted so JS will consume it on next attach.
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

    fun resumeIfPersisted(context: Context) {
      val prefs = context.getSharedPreferences(MONITOR_STORE, Context.MODE_PRIVATE)
      val enabled = prefs.getBoolean(KEY_PERSISTED_ENABLED, false) &&
        !prefs.getBoolean(KEY_PENDING_USER_PAUSE, false)
      if (!enabled || !NotificationManagerCompat.from(context).areNotificationsEnabled()) {
        return
      }
      try {
        ContextCompat.startForegroundService(
          context,
          Intent(context, AgentMonitorService::class.java).setAction(ACTION_RESUME_BACKGROUND)
        )
      } catch (_: SecurityException) {
        // Ignore if background FGS launch is blocked by OS policy on this device.
      } catch (_: IllegalStateException) {
        // Ignore if background FGS launch is blocked by OS policy on this device.
      }
    }

    private fun restoreDesiredStateFromPrefs(context: Context) {
      val prefs = context.getSharedPreferences(MONITOR_STORE, Context.MODE_PRIVATE)
      val enabled = prefs.getBoolean(KEY_PERSISTED_ENABLED, false) &&
        !prefs.getBoolean(KEY_PENDING_USER_PAUSE, false) &&
        NotificationManagerCompat.from(context).areNotificationsEnabled()
      val scheme = prefs.getString(KEY_PERSISTED_SCHEME, null)
        ?.takeIf { it.isNotBlank() } ?: "harpia"
      synchronized(lock) {
        currentScheme = scheme
        desiredRunning = enabled
        if (!enabled) {
          currentNotification = null
        }
      }
    }

    private fun hasPendingUserPauseLocked(context: Context): Boolean =
      context.getSharedPreferences(MONITOR_STORE, Context.MODE_PRIVATE)
        .getBoolean(KEY_PENDING_USER_PAUSE, false)

    private fun persistPendingUserPause(context: Context, pending: Boolean) {
      context.getSharedPreferences(MONITOR_STORE, Context.MODE_PRIVATE)
        .edit()
        .putBoolean(KEY_PENDING_USER_PAUSE, pending)
        .apply()
    }

    private fun persistMonitorState(context: Context, enabled: Boolean, scheme: String?) {
      val editor = context.getSharedPreferences(MONITOR_STORE, Context.MODE_PRIVATE)
        .edit()
        .putBoolean(KEY_PERSISTED_ENABLED, enabled)
      if (!scheme.isNullOrBlank()) {
        editor.putString(KEY_PERSISTED_SCHEME, scheme)
      }
      editor.apply()
    }

    /**
     * When the OS recreates the process headlessly (after OOM kill or reboot), boot the
     * Bridgeless ReactHost on the main thread so JS WebSockets reconnect without an Activity.
     */
    internal fun ensureReactHostStarted(application: Application?) {
      val reactApplication = application as? ReactApplication ?: return
      Handler(Looper.getMainLooper()).post {
        try {
          val reactHost = reactApplication.reactHost
          if (reactHost != null && reactHost.currentReactContext == null) {
            reactHost.start()
          }
        } catch (_: IllegalStateException) {
          // Defensive guard against host startup errors during headless boot.
        } catch (_: SecurityException) {
          // Defensive guard against host startup errors during headless boot.
        }
      }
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
      if (synchronized(lock) { hasPendingUserPauseLocked(context) }) {
        return false
      }
      AgentNotifications.ensureChannels(context)
      val active = data["active"] == "true"
      val notification = if (active || data.containsKey("activity_line_0")) {
        buildActivityNotification(context, scheme, data, active)
      } else {
        buildIdleNotification(context, scheme, data["activity_body"])
      }
      val action = synchronized(lock) {
        if (hasPendingUserPauseLocked(context)) {
          MonitorSyncAction.SKIP_PENDING_PAUSE
        } else {
          val resolved = resolveSyncAction()
          if (resolved != MonitorSyncAction.SKIP_BACKGROUND) {
            persistMonitorState(context, enabled = true, scheme = scheme)
            currentScheme = scheme
            currentNotification = notification
            desiredRunning = true
          }
          resolved
        }
      }
      return when (action) {
        MonitorSyncAction.UPDATE_NOTIFICATION -> {
          context.getSystemService(NotificationManager::class.java)
            .notify(MONITOR_NOTIFICATION_ID, notification)
          true
        }
        MonitorSyncAction.WAIT_FOR_PENDING_START -> true
        MonitorSyncAction.START_SERVICE -> startMonitorService(context)
        MonitorSyncAction.SKIP_BACKGROUND, MonitorSyncAction.SKIP_PENDING_PAUSE -> false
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
      clearPendingStart(context)
      false
    } catch (_: IllegalStateException) {
      clearPendingStart(context)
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

    private fun clearPendingStart(context: Context) {
      synchronized(lock) {
        startPending = false
        if (!running) {
          desiredRunning = false
          currentNotification = null
          persistMonitorState(context, enabled = false, scheme = null)
        }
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
