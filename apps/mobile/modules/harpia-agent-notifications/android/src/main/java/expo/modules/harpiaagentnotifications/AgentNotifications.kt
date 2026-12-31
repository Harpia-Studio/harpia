package expo.modules.harpiaagentnotifications

import android.app.AlarmManager
import android.app.Application
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.ContentResolver
import android.content.Context
import android.content.Intent
import android.content.SharedPreferences
import android.content.res.Resources
import android.media.AudioAttributes
import android.media.MediaPlayer
import android.media.RingtoneManager
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.RemoteInput
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.ProcessLifecycleOwner
import com.google.firebase.messaging.RemoteMessage
import expo.modules.notifications.service.ExpoFirebaseMessagingService
import java.io.IOException
import java.security.MessageDigest
import java.util.UUID
import java.util.concurrent.atomic.AtomicBoolean
import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject

class AgentMessagingService : ExpoFirebaseMessagingService() {
  override fun onMessageReceived(remoteMessage: RemoteMessage) {
    if (remoteMessage.data["harpia_kind"] == "agent_activity") {
      AgentNotifications.receive(this, remoteMessage.data)
    } else {
      super.onMessageReceived(remoteMessage)
    }
  }
}

class AgentActivityDismissReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    AgentNotifications.dismiss(context)
  }
}

class AgentActivityExpiryReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    AgentNotifications.expire(context)
  }
}

class AgentAlertReplyReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    AgentNotifications.handleInlineReply(context, intent)
  }
}

private enum class AlertTone(
  val channelToken: String,
  val channelLabel: String,
  val rawResName: String?,
  val rawResId: Int?
) {
  HARPIA_INPUT(
    "harpia-input",
    "Agent alerts · Harpia attention",
    "agent_alert_input",
    R.raw.agent_alert_input
  ),
  HARPIA_DONE(
    "harpia-done",
    "Agent alerts · Harpia done",
    "agent_alert_completion",
    R.raw.agent_alert_completion
  ),
  SYSTEM("system", "Agent alerts · System", null, null),
  SILENT("silent", "Agent alerts · Silent", null, null)
}

private data class LocalAlertAudio(
  val channelId: String,
  val tone: AlertTone,
  val vibrationEnabled: Boolean
)

private data class PushAlertAudio(
  val channelId: String,
  val tone: AlertTone?,
  val vibrationEnabled: Boolean
)

/** Handles data pushes natively so delivery does not depend on a running JS bridge. */
object AgentNotifications {
  private const val STORE = "harpia-agent-notifications"
  private const val ACTIVITY_CHANNEL = "agent-activity"
  private const val ALERT_CHANNEL = "agent-alerts"
  private const val ACTIVITY_TAG = "harpia-agent-activity"
  private const val ALERT_TAG = "harpia-agent-alert"
  private const val ALERT_THREAD_TAG = "$ALERT_TAG-thread:"
  private const val LOCAL_ALERT_TAG = "harpia-local-alert:"
  private const val LOCAL_ALERT_GROUP = "harpia-local-alerts"
  private const val LOCAL_ALERT_SUMMARY_TAG = "$LOCAL_ALERT_GROUP-summary"
  private const val ACTIVITY_ID = 73001
  private const val MAX_MESSAGE_AGE_MS = 10 * 60 * 1000L
  private const val RUNNING_LIFETIME_MS = 2 * 60 * 60 * 1000L
  private const val MAX_LIFETIME_MS = 24 * 60 * 60 * 1000L

  data class PendingNotificationReply(
    val replyId: String,
    val environmentId: String,
    val threadId: String,
    val text: String,
    val alertKey: String
  )

  internal fun setNotificationReplyListener(
    listener: ((PendingNotificationReply) -> Unit)?
  ) {
    AgentInlineReplies.setNotificationReplyListener(listener)
  }

  fun peekPendingNotificationReplies(context: Context): List<PendingNotificationReply> =
    AgentInlineReplies.peekPendingNotificationReplies(context)

  fun acknowledgePendingNotificationReply(context: Context, replyId: String): Boolean =
    AgentInlineReplies.acknowledgePendingNotificationReply(context, replyId)

  fun consumePendingNotificationReplies(context: Context): List<PendingNotificationReply> =
    AgentInlineReplies.consumePendingNotificationReplies(context)

  @Synchronized
  fun configure(
    context: Context,
    deviceId: String,
    userId: String,
    scheme: String,
    ongoingEnabled: Boolean
  ) {
    val prefs = context.getSharedPreferences(STORE, Context.MODE_PRIVATE)
    // JS identity is empty on a cold start. Compare the durable identity here
    // so reopening preserves cards, dismissal and replay history for this user.
    if (prefs.getString("userId", null) != userId ||
      prefs.getString("deviceId", null) != deviceId
    ) {
      clear(context)
    }
    val wasEnabled = prefs.getBoolean("ongoing", false)
    prefs.edit().putString(
      "deviceId",
      deviceId
    ).putString("userId", userId).putString("scheme", scheme)
      .putBoolean("enabled", true).putBoolean("ongoing", ongoingEnabled).apply()
    if (ongoingEnabled && !wasEnabled) prefs.edit().putBoolean("dismissed", false).apply()
    if (!ongoingEnabled) cancelActivity(context)
    channels(context)
  }

  /**
   * Configures the user's in-app alert sound and vibration preference.
   * Android 8+ locks sound/vibration per NotificationChannel once created, so each
   * active sound+vibration profile uses its own channel ID and obsolete dynamic channels
   * are pruned automatically.
   */
  @Synchronized
  fun configureAlertAudio(context: Context, soundId: String, vibrationEnabled: Boolean) {
    channels(context)
    AgentAlertAudio.configureAlertAudio(
      context,
      context.getSharedPreferences(STORE, Context.MODE_PRIVATE),
      soundId,
      vibrationEnabled
    )
  }

  fun playSoundPreview(context: Context, soundId: String, soundKind: String): Boolean =
    AgentAlertAudio.playSoundPreview(context, soundId, soundKind)

  fun stopSoundPreview() {
    AgentAlertAudio.stopSoundPreview()
  }

  @Synchronized
  fun clear(context: Context) {
    cancelActivity(context)
    AgentAlertAudio.clearPreservingAudio(context.getSharedPreferences(STORE, Context.MODE_PRIVATE))
    val manager = manager(context)
    manager.activeNotifications.filter {
      it.tag == ACTIVITY_TAG || it.tag == ALERT_TAG ||
        it.tag?.startsWith(ALERT_THREAD_TAG) == true ||
        it.tag?.startsWith("$ALERT_TAG-summary:") == true
    }
      .forEach { manager.cancel(it.tag, it.id) }
  }

  data class LocalAlert(
    val alertKey: String,
    val title: String,
    val body: String,
    val path: String?,
    val actionLabel: String?,
    val bypassOnScreenCheck: Boolean = false,
    val soundKind: String = "input",
    val soundId: String? = null,
    val vibrationEnabled: Boolean? = null,
    val replyEnvironmentId: String? = null,
    val replyThreadId: String? = null,
    val replyLabel: String? = null,
    val replyHint: String? = null
  )

  /** Posts a high-priority local alert (for direct LAN/Tailscale connections without FCM). */
  @Synchronized
  fun postLocalAlert(context: Context, scheme: String, alert: LocalAlert): Boolean {
    if (!NotificationManagerCompat.from(context).areNotificationsEnabled()) return false
    channels(context)
    val prefs = context.getSharedPreferences(STORE, Context.MODE_PRIVATE)
    val audio = AgentAlertAudio.resolveLocalAlertAudio(context, prefs, alert)
    val resumed = ProcessLifecycleOwner.get().lifecycle.currentState.isAtLeast(
      Lifecycle.State.RESUMED
    )
    val visibleThread = threadOnScreen
    val onScreen = resumed && visibleThread != null && alert.path == visibleThread
    val suppressed = !alert.bypassOnScreenCheck && onScreen
    if (!suppressed) {
      notifyLocalAlert(context, scheme, alert, audio)
    }
    val channelEnabled = Build.VERSION.SDK_INT < 26 ||
      manager(context).getNotificationChannel(audio.channelId)?.importance !=
      NotificationManager.IMPORTANCE_NONE
    return !suppressed && channelEnabled
  }

  private fun notifyLocalAlert(
    context: Context,
    scheme: String,
    alert: LocalAlert,
    audio: LocalAlertAudio
  ) {
    val safeTitle = alert.title.take(120)
    val safeBody = alert.body.take(608)
    val tag = "$LOCAL_ALERT_TAG${alert.alertKey}"
    val openIntent = contentIntent(context, scheme, alert.path, alert.alertKey.hashCode())
    val builder = base(context, audio.channelId, isAlert = true)
      .setContentTitle(safeTitle)
      .setContentText(safeBody)
      .setStyle(NotificationCompat.BigTextStyle().bigText(safeBody))
      .setCategory(NotificationCompat.CATEGORY_MESSAGE)
      .setShowWhen(true)
      .setAutoCancel(true)
      .setGroup(LOCAL_ALERT_GROUP)
      .setContentIntent(openIntent)
    AgentAlertAudio.applyPreOreoAudio(context, builder, audio.tone, audio.vibrationEnabled)
    if (audio.tone == AlertTone.SILENT && !audio.vibrationEnabled) {
      builder.setSilent(true)
    }
    AgentInlineReplies.addInlineReplyAction(context, builder, alert)
    if (!alert.actionLabel.isNullOrBlank() && openIntent != null) {
      builder.addAction(0, alert.actionLabel.take(24), openIntent)
    }
    manager(context).notify(tag, 0, builder.build())
    postLocalGroupSummary(context, scheme, audio.channelId)
  }

  internal fun handleInlineReply(context: Context, intent: Intent) {
    AgentInlineReplies.handleInlineReply(context, intent)
  }

  @Synchronized
  fun cancelLocalAlert(context: Context, alertKey: String) {
    val notificationManager = manager(context)
    notificationManager.cancel("$LOCAL_ALERT_TAG$alertKey", 0)
    val remaining = notificationManager.activeNotifications.count {
      it.tag?.startsWith(LOCAL_ALERT_TAG) == true
    }
    if (remaining <= 1) {
      notificationManager.cancel(LOCAL_ALERT_SUMMARY_TAG, 0)
    }
  }

  @Synchronized
  fun cancelAllLocalAlerts(context: Context) {
    val notificationManager = manager(context)
    notificationManager.activeNotifications.filter {
      it.tag?.startsWith(LOCAL_ALERT_TAG) == true || it.tag == LOCAL_ALERT_SUMMARY_TAG
    }.forEach { notificationManager.cancel(it.tag, it.id) }
  }

  private fun postLocalGroupSummary(context: Context, scheme: String, channelId: String) {
    val children = manager(context).activeNotifications.filter {
      it.tag?.startsWith(LOCAL_ALERT_TAG) == true
    }
    if (children.size <= 1) return
    val style = NotificationCompat.InboxStyle()
    children.take(5).forEach {
      val lineTitle = it.notification.extras.getCharSequence(Notification.EXTRA_TITLE)
      val lineText = it.notification.extras.getCharSequence(Notification.EXTRA_TEXT)
      val line = listOfNotNull(
        lineTitle?.takeIf { value -> value.isNotBlank() },
        lineText?.takeIf { value -> value.isNotBlank() }
      ).joinToString(": ")
      if (line.isNotBlank()) style.addLine(line)
    }
    val summary = base(context, channelId, isAlert = true)
      .setContentTitle("${children.size} agent notifications")
      .setContentText(
        children.firstOrNull()?.notification?.extras?.getCharSequence(Notification.EXTRA_TEXT)
          ?: "Open Harpia to review"
      )
      .setStyle(style)
      .setGroup(LOCAL_ALERT_GROUP)
      .setGroupSummary(true)
      .setSilent(true)
      .setAutoCancel(true)
      .setContentIntent(contentIntent(context, scheme, "/", LOCAL_ALERT_GROUP.hashCode()))
      .build()
    manager(context).notify(LOCAL_ALERT_SUMMARY_TAG, 0, summary)
  }

  @Volatile private var threadOnScreen: String? = null

  fun setThreadOnScreen(path: String?) {
    threadOnScreen = path
  }

  @Synchronized
  fun dismiss(context: Context) {
    context.getSharedPreferences(
      STORE,
      Context.MODE_PRIVATE
    ).edit().putBoolean("dismissed", true).apply()
    cancelActivity(context)
  }

  @Synchronized
  fun expire(context: Context, now: Long = System.currentTimeMillis()) {
    val expiresAt = context.getSharedPreferences(
      STORE,
      Context.MODE_PRIVATE
    ).getLong("expiresAt", 0)
    // An already-dispatched alarm must not remove a newer run's card.
    if (expiresAt > 0 && expiresAt <= now) cancelActivity(context)
  }

  @Synchronized
  fun receive(context: Context, data: Map<String, String>) {
    val prefs = context.getSharedPreferences(STORE, Context.MODE_PRIVATE)
    val updatedAt = data["updated_at"]?.toLongOrNull() ?: return
    val deviceId = prefs.getString("deviceId", null)
    val userId = prefs.getString("userId", null)
    val registered = prefs.getBoolean("enabled", false) &&
      deviceId != null && userId != null &&
      data["device_id"] == deviceId &&
      data["user_hash"] == userHash(userId, deviceId)
    val fresh = System.currentTimeMillis() - updatedAt in -MAX_MESSAGE_AGE_MS..MAX_MESSAGE_AGE_MS
    if (registered && fresh && NotificationManagerCompat.from(context).areNotificationsEnabled()) {
      channels(context)
      val scheme = prefs.getString("scheme", "harpia") ?: "harpia"
      val alerted = showAlert(context, prefs, scheme, data)
      updateActivity(context, prefs, data, updatedAt, alerted)
    }
  }

  // The relay sends this hash instead of the account id, which FCM would see.
  private fun userHash(userId: String, deviceId: String): String =
    MessageDigest.getInstance("SHA-256").digest("$userId:$deviceId".toByteArray())
      .joinToString("") { "%02x".format(it) }

  private fun showAlert(
    context: Context,
    prefs: SharedPreferences,
    scheme: String,
    data: Map<String, String>
  ): Boolean {
    // Queue retries carry the same alert id. Keep a bounded history even when
    // notification A is retried after notification B has already arrived.
    val alertId = data["alert_id"]
    val seen = prefs.getString("seenAlertsOrdered", null)?.split('\n')
      ?: prefs.getStringSet("seenAlerts", emptySet()).orEmpty().toList()
    if (alertId != null && alertId !in seen) {
      // Consume suppressed alerts so retries cannot resurface them later.
      val resumed = ProcessLifecycleOwner.get().lifecycle.currentState.isAtLeast(
        Lifecycle.State.RESUMED
      )
      val visibleThread = threadOnScreen
      val onScreen = resumed && visibleThread != null && data["alert_path"] == visibleThread
      val current = advanceThreadAlert(prefs, data)
      val audio = resolvePushAlertAudio(context, prefs, data)
      if (!onScreen && current) {
        postAlert(context, scheme, data, alertId, audio)
      }
      prefs.edit().remove("seenAlerts").putString(
        "seenAlertsOrdered",
        (seen.takeLast(63) + alertId).joinToString("\n")
      ).apply()
      // Android drops posts to a blocked channel, so that alert shows nothing.
      return !onScreen && current && (
        Build.VERSION.SDK_INT < 26 ||
          manager(context).getNotificationChannel(audio.channelId)?.importance !=
          NotificationManager.IMPORTANCE_NONE
        )
    }
    return false
  }

  private fun resolvePushAlertAudio(
    context: Context,
    prefs: SharedPreferences,
    data: Map<String, String>
  ): PushAlertAudio = AgentAlertAudio.resolvePushAlertAudio(context, prefs, data, ALERT_CHANNEL)

  private fun postAlert(
    context: Context,
    scheme: String,
    data: Map<String, String>,
    alertId: String,
    audio: PushAlertAudio
  ) {
    val title = data["alert_title"].orEmpty().take(120)
    // Grouped alerts list up to five 120-character thread titles.
    val body = data["alert_body"].orEmpty().take(608)
    val threadGroup = data["alert_group"]?.takeIf { it.isNotBlank() }
    // alert_id is unique per turn; keying on the thread makes its next alert replace this one.
    // The tag carries the whole group, since distinct groups can share a String hash.
    val tag = threadGroup?.let { "$ALERT_THREAD_TAG$it" } ?: ALERT_TAG
    val id = if (threadGroup != null) 0 else alertId.hashCode()
    val group = threadGroup ?: ALERT_TAG
    val builder = base(context, audio.channelId, isAlert = true)
      .setContentTitle(title).setContentText(body)
      .setStyle(NotificationCompat.BigTextStyle().bigText(body))
      .setAutoCancel(true)
      .setGroup(group)
      .setContentIntent(
        contentIntent(context, scheme, data["alert_path"], (threadGroup ?: alertId).hashCode()),
      )
    if (audio.tone != null) {
      AgentAlertAudio.applyPreOreoAudio(context, builder, audio.tone, audio.vibrationEnabled)
      if (audio.tone == AlertTone.SILENT && !audio.vibrationEnabled) {
        builder.setSilent(true)
      }
    }
    manager(context).notify(tag, id, builder.build())
    postGroupSummary(context, scheme, group, data, audio.channelId)
  }

  // updated_at is when the relay read the thread's current state, so unlike the turn's own
  // time it never moves backward: a push stamped earlier than the thread's last alert is late.
  private fun advanceThreadAlert(prefs: SharedPreferences, data: Map<String, String>): Boolean {
    val group = data["alert_group"]?.takeIf { it.isNotBlank() }
    val at = data["updated_at"]?.toLongOrNull()
    if (group == null || at == null) return true
    val times = prefs.getString("threadAlertTimes", null)?.lines().orEmpty()
      .mapNotNull { line ->
        val parts = line.split('\t', limit = 2)
        parts.getOrNull(1)?.let { key -> parts[0].toLongOrNull()?.let { key to it } }
      }
      .toMap()
    val late = at < (times[group] ?: Long.MIN_VALUE)
    if (!late) {
      val kept = (times - group).entries.toList().takeLast(63).map { "${it.value}\t${it.key}" }
      prefs.edit().putString("threadAlertTimes", (kept + "$at\t$group").joinToString("\n")).apply()
    }
    return !late
  }

  private fun postGroupSummary(
    context: Context,
    scheme: String,
    group: String,
    data: Map<String, String>,
    channelId: String
  ) {
    val children = manager(context).activeNotifications.filter {
      it.tag == ALERT_TAG && it.notification.group == group
    }
    if (children.size <= 1) return
    val style = NotificationCompat.InboxStyle()
    children.forEach {
      style.addLine(it.notification.extras.getCharSequence(Notification.EXTRA_TEXT))
    }
    val summary = base(context, channelId, isAlert = true)
      .setContentTitle(data["alert_title"].orEmpty().take(120))
      .setContentText(data["alert_body"].orEmpty().take(608))
      .setStyle(style)
      .setGroup(group)
      .setGroupSummary(true)
      .setSilent(true)
      .setAutoCancel(true)
      .setContentIntent(contentIntent(context, scheme, data["alert_path"], 0))
      .build()
    manager(context).notify("$ALERT_TAG-summary:$group", 0, summary)
  }

  /**
   * Renders a relay-shaped payload without the registration, freshness and
   * foreground checks, for the showcase capture's staged notifications.
   */
  @Synchronized
  fun showcase(context: Context, scheme: String, data: Map<String, String>) {
    channels(context)
    val legacyAudio = PushAlertAudio(ALERT_CHANNEL, tone = null, vibrationEnabled = true)
    data["alert_id"]?.let { postAlert(context, scheme, data, it, legacyAudio) }
    showActivity(context, scheme, data, data["active"] == "true", RUNNING_LIFETIME_MS)
  }

  private fun updateActivity(
    context: Context,
    prefs: SharedPreferences,
    data: Map<String, String>,
    updatedAt: Long,
    alerted: Boolean
  ) {
    val terminal = singleTerminal(data)
    // Only a one-row card on the alert's own thread is known to show nothing more
    // than the alert. Grouped alerts and cards with other rows stay visible.
    val covered = terminal?.takeIf { alerted && data["alert_path"] == data["activity_path"] }
    if (covered != null) coverTerminal(prefs, covered, updatedAt)
    if (updatedAt < prefs.getLong("lastUpdate", 0)) {
      // A newer replay of this same finish may already show the card.
      if (isCovered(prefs, prefs.getString("lastTerminal", null))) cancelActivity(context)
      return
    }
    prefs.edit().putLong("lastUpdate", updatedAt).putString("lastTerminal", terminal).apply()
    val active = data["active"] == "true"
    // Use absolute state expiry: a replay must not extend a finished card or
    // make an abandoned host look active indefinitely. Older relays omit it.
    val expiresAt = data["activity_expires_at"]?.toLongOrNull()
      ?: if (active) updatedAt + RUNNING_LIFETIME_MS else 0L
    val remainingMs = (expiresAt - System.currentTimeMillis()).coerceAtMost(MAX_LIFETIME_MS)
    val wasActive = prefs.getBoolean("lastActive", false)
    prefs.edit().putBoolean("lastActive", active).apply()
    if (remainingMs <= 0 || !prefs.getBoolean("ongoing", false)) {
      cancelActivity(context)
      prefs.edit().putBoolean("dismissed", false).apply()
      return
    }
    // Dismissing a run includes its finished card. A new run, or toggling
    // activity off/on, arms it again; terminal replays stay dismissed.
    if (active && !wasActive) prefs.edit().putBoolean("dismissed", false).apply()
    if (prefs.getBoolean("dismissed", false) || isCovered(prefs, terminal)) {
      cancelActivity(context)
    } else {
      val scheme = prefs.getString("scheme", "harpia") ?: "harpia"
      showActivity(context, scheme, data, active, remainingMs)
    }
  }

  /** Identifies a finished one-thread card by its path, phase and absolute expiry. */
  private fun singleTerminal(data: Map<String, String>): String? {
    val phase = data["activity_phase"]
    val finished = phase == "completed" || phase == "failed"
    val single = data.containsKey("activity_line_0") && !data.containsKey("activity_line_1")
    val expiresAt = data["activity_expires_at"]
    return "${data["activity_path"]}\n$phase\n$expiresAt"
      .takeIf { finished && single && expiresAt != null }
  }

  private fun isCovered(prefs: SharedPreferences, terminal: String?) =
    terminal != null && terminal == prefs.getString("coveredTerminal", null)

  private fun coverTerminal(prefs: SharedPreferences, terminal: String?, updatedAt: Long) {
    if (updatedAt >= prefs.getLong("lastUpdate", 0) ||
      prefs.getString("lastTerminal", null) == terminal
    ) {
      prefs.edit().putString("coveredTerminal", terminal).apply()
    }
  }

  private fun showActivity(
    context: Context,
    scheme: String,
    data: Map<String, String>,
    active: Boolean,
    remainingMs: Long
  ) {
    val dismissIntent = PendingIntent.getBroadcast(
      context,
      ACTIVITY_ID,
      Intent(context, AgentActivityDismissReceiver::class.java),
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    )
    val presentation = ActivityPresentation(data, active)
    val openThread = contentIntent(context, scheme, data["activity_path"], ACTIVITY_ID)
    // Retained results still need Android's ongoing flag to remain promoted.
    val ongoing = active || Build.VERSION.SDK_INT >= 36
    val builder = base(context, ACTIVITY_CHANNEL, isAlert = false)
      .setOngoing(ongoing).setOnlyAlertOnce(true).setSilent(true)
      .setTimeoutAfter(remainingMs)
      // Live Updates must remain uncolorized to qualify for promotion.
      .setColorized(false)
      .setRequestPromotedOngoing(ongoing)
      .setShortCriticalText(if (ongoing) presentation.chip else null)
      .setContentIntent(openThread)
      .setDeleteIntent(dismissIntent)
    presentation.applyTo(builder, context)
    val action = presentation.action
    if (action != null && openThread != null) builder.addAction(0, action, openThread)
    if (ongoing) builder.addAction(0, "Dismiss", dismissIntent)
    manager(context).notify(ACTIVITY_TAG, ACTIVITY_ID, builder.build())
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
      // Notification timeouts were added in API 26. One inexact alarm also
      // expires cards on Android 7, including when the app process has exited.
      // No exact-alarm permission, foreground service or periodic work needed.
      val expiresAt = System.currentTimeMillis() + remainingMs
      context.getSharedPreferences(STORE, Context.MODE_PRIVATE).edit()
        .putLong("expiresAt", expiresAt).apply()
      context.getSystemService(
        AlarmManager::class.java
      ).setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, expiresAt, expiryIntent(context))
    }
  }

  private fun expiryIntent(context: Context): PendingIntent = PendingIntent.getBroadcast(
    context,
    ACTIVITY_ID,
    Intent(context, AgentActivityExpiryReceiver::class.java),
    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
  )

  private fun cancelActivity(context: Context) {
    manager(context).cancel(ACTIVITY_TAG, ACTIVITY_ID)
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
      context.getSystemService(AlarmManager::class.java).cancel(expiryIntent(context))
      context.getSharedPreferences(STORE, Context.MODE_PRIVATE).edit().remove("expiresAt").apply()
    }
  }

  private fun manager(context: Context) = context.getSystemService(NotificationManager::class.java)

  internal fun ensureChannels(context: Context) {
    channels(context)
  }

  internal fun baseActivityBuilder(context: Context): NotificationCompat.Builder =
    base(context, ACTIVITY_CHANNEL, isAlert = false)

  internal fun buildContentIntent(
    context: Context,
    scheme: String,
    path: String?,
    id: Int
  ): PendingIntent? = contentIntent(context, scheme, path, id)

  private fun channels(context: Context) {
    if (Build.VERSION.SDK_INT >= 26) {
      manager(context).createNotificationChannels(
        listOf(
          NotificationChannel(ALERT_CHANNEL, "Agent alerts", NotificationManager.IMPORTANCE_HIGH),
          NotificationChannel(
            ACTIVITY_CHANNEL,
            "Ongoing agent activity",
            NotificationManager.IMPORTANCE_LOW
          ),
        )
      )
    }
  }

  private fun base(
    context: Context,
    channel: String,
    isAlert: Boolean
  ): NotificationCompat.Builder {
    val isLegacyAlert = channel == ALERT_CHANNEL
    return NotificationCompat.Builder(context, channel)
      .setPriority(
        if (isAlert) NotificationCompat.PRIORITY_HIGH else NotificationCompat.PRIORITY_LOW
      )
      .setDefaults(if (isLegacyAlert) Notification.DEFAULT_ALL else 0)
      .setSmallIcon(R.drawable.agent_activity_mark)
      .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
      .setShowWhen(false)
  }

  private fun contentIntent(
    context: Context,
    scheme: String,
    path: String?,
    id: Int
  ): PendingIntent? {
    val threadPath = path?.takeIf { it.startsWith("/threads/") }
    val route = threadPath?.takeUnless { it.contains('?') || it.contains('#') } ?: "/"
    val intent = context.packageManager.getLaunchIntentForPackage(context.packageName)
      ?: return null
    intent.setAction(Intent.ACTION_VIEW).setData(Uri.parse("$scheme:/$route"))
      .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
    return PendingIntent.getActivity(
      context,
      id,
      intent,
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    )
  }
}

private object AgentInlineReplies {
  private const val REPLY_STORE = "harpia-agent-notification-replies"
  private const val KEY_PENDING_REPLIES = "pendingReplies"
  private const val MAX_PENDING_REPLIES = 32
  private const val KEY_INLINE_REPLY = "harpia_inline_reply"
  private const val EXTRA_REPLY_ENV_ID = "harpia_reply_environment_id"
  private const val EXTRA_REPLY_THREAD_ID = "harpia_reply_thread_id"
  private const val EXTRA_REPLY_ALERT_KEY = "harpia_reply_alert_key"

  private val replyLock = Any()
  private var onNotificationReplyListener:
    ((AgentNotifications.PendingNotificationReply) -> Unit)? = null

  fun setNotificationReplyListener(
    listener: ((AgentNotifications.PendingNotificationReply) -> Unit)?
  ) {
    synchronized(replyLock) {
      onNotificationReplyListener = listener
    }
  }

  fun peekPendingNotificationReplies(
    context: Context
  ): List<AgentNotifications.PendingNotificationReply> = synchronized(replyLock) {
    val prefs = context.getSharedPreferences(REPLY_STORE, Context.MODE_PRIVATE)
    prefs.getString(KEY_PENDING_REPLIES, null)
      ?.let(::decodePendingReplies)
      .orEmpty()
  }

  fun acknowledgePendingNotificationReply(context: Context, replyId: String): Boolean =
    synchronized(replyLock) {
      val prefs = context.getSharedPreferences(REPLY_STORE, Context.MODE_PRIVATE)
      val existing = prefs.getString(KEY_PENDING_REPLIES, null)
        ?.let(::decodePendingReplies)
        .orEmpty()
      val remaining = existing.filterNot { it.replyId == replyId }
      if (remaining.size == existing.size) {
        false
      } else {
        savePendingRepliesLocked(prefs, remaining)
        true
      }
    }

  fun consumePendingNotificationReplies(
    context: Context
  ): List<AgentNotifications.PendingNotificationReply> = synchronized(replyLock) {
    val prefs = context.getSharedPreferences(REPLY_STORE, Context.MODE_PRIVATE)
    val raw = prefs.getString(KEY_PENDING_REPLIES, null)
    if (raw == null) {
      emptyList()
    } else {
      prefs.edit().remove(KEY_PENDING_REPLIES).apply()
      decodePendingReplies(raw)
    }
  }

  fun addInlineReplyAction(
    context: Context,
    builder: NotificationCompat.Builder,
    alert: AgentNotifications.LocalAlert
  ) {
    val envId = alert.replyEnvironmentId?.takeIf { it.isNotBlank() }
    val threadId = alert.replyThreadId?.takeIf { it.isNotBlank() }
    val replyLabel = alert.replyLabel?.takeIf { it.isNotBlank() }?.take(24)
    if (envId == null || threadId == null || replyLabel == null) return
    val replyHint = alert.replyHint?.takeIf { it.isNotBlank() }?.take(64) ?: replyLabel
    val replyIntent = Intent(context, AgentAlertReplyReceiver::class.java)
      .putExtra(EXTRA_REPLY_ENV_ID, envId)
      .putExtra(EXTRA_REPLY_THREAD_ID, threadId)
      .putExtra(EXTRA_REPLY_ALERT_KEY, alert.alertKey)
    val flags = PendingIntent.FLAG_UPDATE_CURRENT or
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) PendingIntent.FLAG_MUTABLE else 0
    val pendingIntent = PendingIntent.getBroadcast(
      context,
      ("reply:${alert.alertKey}").hashCode(),
      replyIntent,
      flags
    )
    val remoteInput = RemoteInput.Builder(KEY_INLINE_REPLY)
      .setLabel(replyHint)
      .build()
    val action = NotificationCompat.Action.Builder(0, replyLabel, pendingIntent)
      .addRemoteInput(remoteInput)
      .setAllowGeneratedReplies(false)
      .build()
    builder.addAction(action)
  }

  fun handleInlineReply(context: Context, intent: Intent) {
    val envId = intent.getStringExtra(EXTRA_REPLY_ENV_ID)?.takeIf { it.isNotBlank() }
    val threadId = intent.getStringExtra(EXTRA_REPLY_THREAD_ID)?.takeIf { it.isNotBlank() }
    val alertKey = intent.getStringExtra(EXTRA_REPLY_ALERT_KEY)?.takeIf { it.isNotBlank() }
      ?: if (envId != null && threadId != null) "$envId:$threadId" else null
    if (alertKey != null) {
      AgentNotifications.cancelLocalAlert(context, alertKey)
    }
    val text = RemoteInput.getResultsFromIntent(intent)
      ?.getCharSequence(KEY_INLINE_REPLY)
      ?.toString()
      ?.trim()
      ?.takeIf { it.isNotEmpty() }
    if (text != null && envId != null && threadId != null) {
      val resolvedAlertKey = alertKey ?: "$envId:$threadId"
      deliverOrQueueReply(
        context,
        AgentNotifications.PendingNotificationReply(
          replyId = UUID.randomUUID().toString(),
          environmentId = envId,
          threadId = threadId,
          text = text,
          alertKey = resolvedAlertKey
        )
      )
    }
  }

  private fun deliverOrQueueReply(
    context: Context,
    reply: AgentNotifications.PendingNotificationReply
  ) {
    val listener = synchronized(replyLock) {
      enqueuePendingReplyLocked(context, reply)
      onNotificationReplyListener
    }
    if (listener != null) {
      try {
        listener.invoke(reply)
      } catch (_: IllegalStateException) {
        // Reply is already persisted in REPLY_STORE and will be replayed on next attach.
      } catch (_: IllegalArgumentException) {
        // Reply is already persisted in REPLY_STORE and will be replayed on next attach.
      }
    } else {
      AgentMonitorService.ensureReactHostStarted(context.applicationContext as? Application)
    }
  }

  private fun enqueuePendingReplyLocked(
    context: Context,
    reply: AgentNotifications.PendingNotificationReply
  ) {
    val prefs = context.getSharedPreferences(REPLY_STORE, Context.MODE_PRIVATE)
    val existing = prefs.getString(KEY_PENDING_REPLIES, null)
      ?.let(::decodePendingReplies)
      .orEmpty()
    val next = (existing + reply).takeLast(MAX_PENDING_REPLIES)
    savePendingRepliesLocked(prefs, next)
  }

  private fun savePendingRepliesLocked(
    prefs: SharedPreferences,
    replies: List<AgentNotifications.PendingNotificationReply>
  ) {
    if (replies.isEmpty()) {
      prefs.edit().remove(KEY_PENDING_REPLIES).apply()
      return
    }
    val encoded = JSONArray().apply {
      replies.forEach { item ->
        put(
          JSONObject()
            .put("replyId", item.replyId)
            .put("environmentId", item.environmentId)
            .put("threadId", item.threadId)
            .put("text", item.text)
            .put("alertKey", item.alertKey)
        )
      }
    }.toString()
    prefs.edit().putString(KEY_PENDING_REPLIES, encoded).apply()
  }

  private fun decodePendingReplies(raw: String): List<AgentNotifications.PendingNotificationReply> =
    try {
      val array = JSONArray(raw)
      buildList {
        for (index in 0 until array.length()) {
          array.optJSONObject(index)?.let(::decodePendingReply)?.let(::add)
        }
      }
    } catch (_: JSONException) {
      emptyList()
    }

  private fun decodePendingReply(obj: JSONObject): AgentNotifications.PendingNotificationReply? {
    val environmentId = obj.optString("environmentId").takeIf { it.isNotBlank() }
    val threadId = obj.optString("threadId").takeIf { it.isNotBlank() }
    val text = obj.optString("text").takeIf { it.isNotBlank() }
    return if (environmentId == null || threadId == null || text == null) {
      null
    } else {
      val alertKey = obj.optString("alertKey").takeIf { it.isNotBlank() }
        ?: "$environmentId:$threadId"
      val replyId = obj.optString("replyId").takeIf { it.isNotBlank() }
        ?: "$alertKey:${text.hashCode()}"
      AgentNotifications.PendingNotificationReply(replyId, environmentId, threadId, text, alertKey)
    }
  }
}

private object AgentAlertAudio {
  private const val DYNAMIC_ALERT_PREFIX = "agent-alerts-v2-"
  private const val KEY_SOUND_ID = "alertSoundId"
  private const val KEY_VIBRATION_ENABLED = "alertVibrationEnabled"
  private val ALERT_VIBRATION_PATTERN = longArrayOf(0L, 180L, 90L, 180L)

  private val previewLock = Any()
  private var activePreviewRelease: (() -> Unit)? = null
  private var previewGeneration: Long = 0L

  fun configureAlertAudio(
    context: Context,
    prefs: SharedPreferences,
    soundId: String,
    vibrationEnabled: Boolean
  ) {
    val normalized = normalizeSoundId(soundId)
    prefs.edit()
      .putString(KEY_SOUND_ID, normalized)
      .putBoolean(KEY_VIBRATION_ENABLED, vibrationEnabled)
      .apply()
    syncDynamicAlertChannels(context, normalized, vibrationEnabled)
  }

  fun clearPreservingAudio(prefs: SharedPreferences) {
    val savedSound = prefs.getString(KEY_SOUND_ID, null)
    val savedVibrate = prefs.getBoolean(KEY_VIBRATION_ENABLED, true)
    prefs.edit().clear().apply()
    if (savedSound != null) {
      prefs.edit()
        .putString(KEY_SOUND_ID, savedSound)
        .putBoolean(KEY_VIBRATION_ENABLED, savedVibrate)
        .apply()
    }
  }

  fun resolveLocalAlertAudio(
    context: Context,
    prefs: SharedPreferences,
    alert: AgentNotifications.LocalAlert
  ): LocalAlertAudio {
    val soundId = normalizeSoundId(alert.soundId ?: prefs.getString(KEY_SOUND_ID, "harpia"))
    val vibrationEnabled = alert.vibrationEnabled ?: prefs.getBoolean(KEY_VIBRATION_ENABLED, true)
    val tone = resolveAlertTone(soundId, alert.soundKind)
    val channelId = ensureDynamicAlertChannel(context, soundId, alert.soundKind, vibrationEnabled)
    return LocalAlertAudio(channelId, tone, vibrationEnabled)
  }

  fun resolvePushAlertAudio(
    context: Context,
    prefs: SharedPreferences,
    data: Map<String, String>,
    legacyChannel: String
  ): PushAlertAudio {
    val configuredSound = prefs.getString(KEY_SOUND_ID, null)
      ?: return PushAlertAudio(legacyChannel, tone = null, vibrationEnabled = true)
    val vibrate = prefs.getBoolean(KEY_VIBRATION_ENABLED, true)
    val phase = data["activity_phase"]
    val soundKind = if (phase == "completed") "completion" else "input"
    val tone = resolveAlertTone(normalizeSoundId(configuredSound), soundKind)
    val channelId = ensureDynamicAlertChannel(context, configuredSound, soundKind, vibrate)
    return PushAlertAudio(channelId, tone, vibrate)
  }

  fun playSoundPreview(context: Context, soundId: String, soundKind: String): Boolean {
    val generation = beginPreviewSession()
    return when (val tone = resolveAlertTone(normalizeSoundId(soundId), soundKind)) {
      AlertTone.SILENT -> true
      AlertTone.SYSTEM -> playSystemSoundPreview(context, generation)
      AlertTone.HARPIA_INPUT, AlertTone.HARPIA_DONE ->
        tone.rawResId?.let { playRawResourcePreview(context, generation, it) } ?: false
    }
  }

  fun stopSoundPreview() {
    val release = synchronized(previewLock) {
      previewGeneration += 1
      val current = activePreviewRelease
      activePreviewRelease = null
      current
    }
    release?.invoke()
  }

  fun applyPreOreoAudio(
    context: Context,
    builder: NotificationCompat.Builder,
    tone: AlertTone,
    vibrationEnabled: Boolean
  ) {
    if (Build.VERSION.SDK_INT >= 26) return
    when (tone) {
      AlertTone.SILENT -> builder.setSound(null)
      AlertTone.SYSTEM -> builder.setSound(Settings.System.DEFAULT_NOTIFICATION_URI)
      AlertTone.HARPIA_INPUT, AlertTone.HARPIA_DONE -> {
        tone.rawResName?.let { builder.setSound(rawResourceUri(context, it)) }
      }
    }
    if (vibrationEnabled) {
      builder.setVibrate(ALERT_VIBRATION_PATTERN)
    } else {
      builder.setVibrate(longArrayOf(0L))
    }
  }

  private fun normalizeSoundId(soundId: String?): String = when (soundId) {
    "harpia", "harpia-input", "harpia-completion", "system", "silent" -> soundId
    else -> "harpia"
  }

  private fun resolveAlertTone(soundId: String, soundKind: String): AlertTone = when (soundId) {
    "harpia" -> if (soundKind == "completion") AlertTone.HARPIA_DONE else AlertTone.HARPIA_INPUT
    "harpia-input" -> AlertTone.HARPIA_INPUT
    "harpia-completion" -> AlertTone.HARPIA_DONE
    "system" -> AlertTone.SYSTEM
    "silent" -> AlertTone.SILENT
    else -> AlertTone.HARPIA_INPUT
  }

  private fun activeTonesForProfile(soundId: String): List<AlertTone> = when (soundId) {
    "harpia" -> listOf(AlertTone.HARPIA_INPUT, AlertTone.HARPIA_DONE)
    else -> listOf(resolveAlertTone(soundId, "input"))
  }

  private fun dynamicChannelId(tone: AlertTone, vibrationEnabled: Boolean): String =
    "$DYNAMIC_ALERT_PREFIX${tone.channelToken}-${if (vibrationEnabled) "v1" else "v0"}"

  private fun rawResourceUri(context: Context, rawResName: String): Uri =
    Uri.parse("${ContentResolver.SCHEME_ANDROID_RESOURCE}://${context.packageName}/raw/$rawResName")

  private fun notificationAudioAttributes(): AudioAttributes = AudioAttributes.Builder()
    .setUsage(AudioAttributes.USAGE_NOTIFICATION)
    .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
    .build()

  private fun ensureDynamicAlertChannel(
    context: Context,
    soundId: String,
    soundKind: String,
    vibrationEnabled: Boolean
  ): String {
    val tone = resolveAlertTone(normalizeSoundId(soundId), soundKind)
    val channelId = dynamicChannelId(tone, vibrationEnabled)
    if (Build.VERSION.SDK_INT >= 26) {
      val notificationManager = context.getSystemService(NotificationManager::class.java)
      if (notificationManager.getNotificationChannel(channelId) == null) {
        notificationManager.createNotificationChannel(
          buildDynamicChannel(context, channelId, tone, vibrationEnabled)
        )
      }
    }
    return channelId
  }

  private fun syncDynamicAlertChannels(
    context: Context,
    soundId: String,
    vibrationEnabled: Boolean
  ) {
    if (Build.VERSION.SDK_INT < 26) return
    val notificationManager = context.getSystemService(NotificationManager::class.java)
    val activeTones = activeTonesForProfile(soundId)
    val activeIds = activeTones.map { dynamicChannelId(it, vibrationEnabled) }.toSet()
    activeTones.forEach { tone ->
      val channelId = dynamicChannelId(tone, vibrationEnabled)
      if (notificationManager.getNotificationChannel(channelId) == null) {
        notificationManager.createNotificationChannel(
          buildDynamicChannel(context, channelId, tone, vibrationEnabled)
        )
      }
    }
    notificationManager.notificationChannels
      .filter { it.id.startsWith(DYNAMIC_ALERT_PREFIX) && it.id !in activeIds }
      .forEach { notificationManager.deleteNotificationChannel(it.id) }
  }

  private fun buildDynamicChannel(
    context: Context,
    channelId: String,
    tone: AlertTone,
    vibrationEnabled: Boolean
  ): NotificationChannel {
    val channel =
      NotificationChannel(channelId, tone.channelLabel, NotificationManager.IMPORTANCE_HIGH)
    val audioAttrs = notificationAudioAttributes()
    when (tone) {
      AlertTone.SILENT -> channel.setSound(null, null)
      AlertTone.SYSTEM -> channel.setSound(Settings.System.DEFAULT_NOTIFICATION_URI, audioAttrs)
      AlertTone.HARPIA_INPUT, AlertTone.HARPIA_DONE -> {
        tone.rawResName?.let { channel.setSound(rawResourceUri(context, it), audioAttrs) }
      }
    }
    channel.enableVibration(vibrationEnabled)
    if (vibrationEnabled) {
      channel.vibrationPattern = ALERT_VIBRATION_PATTERN
    }
    return channel
  }

  private fun beginPreviewSession(): Long {
    val (generation, previousRelease) = synchronized(previewLock) {
      previewGeneration += 1
      val current = activePreviewRelease
      activePreviewRelease = null
      previewGeneration to current
    }
    previousRelease?.invoke()
    return generation
  }

  private fun playSystemSoundPreview(context: Context, generation: Long): Boolean {
    val uri = try {
      Settings.System.DEFAULT_NOTIFICATION_URI
        ?: RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION)
    } catch (_: SecurityException) {
      null
    } catch (_: IllegalArgumentException) {
      null
    }
    return uri != null && playPreview(generation) { player ->
      player.setDataSource(context, uri)
    }
  }

  private fun playRawResourcePreview(
    context: Context,
    generation: Long,
    rawResId: Int
  ): Boolean = playPreview(generation) { player ->
    val afd = try {
      context.resources.openRawResourceFd(rawResId)
    } catch (error: Resources.NotFoundException) {
      throw IOException("Missing raw audio resource $rawResId", error)
    }
    if (afd == null) {
      throw IOException("Missing raw audio resource $rawResId")
    }
    afd.use { descriptor ->
      player.setDataSource(descriptor.fileDescriptor, descriptor.startOffset, descriptor.length)
    }
  }

  private fun playPreview(
    generation: Long,
    configureDataSource: (MediaPlayer) -> Unit
  ): Boolean {
    var releaseHandle: (() -> Unit)? = null
    var started = false
    val finished = AtomicBoolean(false)
    try {
      val created = MediaPlayer()
      val release = createPreviewRelease(created, finished)
      releaseHandle = release
      created.setAudioAttributes(notificationAudioAttributes())
      configureDataSource(created)
      created.setOnCompletionListener { release() }
      created.setOnErrorListener { _, _, _ ->
        release()
        true
      }
      created.prepare()
      if (isCurrentPreviewGeneration(generation)) {
        created.start()
        started = installPreviewRelease(release, generation, finished)
        if (!started) release()
      } else {
        release()
      }
    } catch (_: IOException) {
      releaseHandle?.invoke()
    } catch (_: IllegalStateException) {
      releaseHandle?.invoke()
    } catch (_: IllegalArgumentException) {
      releaseHandle?.invoke()
    } catch (_: SecurityException) {
      releaseHandle?.invoke()
    }
    return started
  }

  private fun createPreviewRelease(
    player: MediaPlayer,
    finished: AtomicBoolean
  ): () -> Unit {
    lateinit var release: () -> Unit
    release = {
      val shouldRelease = synchronized(previewLock) {
        if (activePreviewRelease === release) {
          activePreviewRelease = null
        }
        finished.compareAndSet(false, true)
      }
      if (shouldRelease) {
        stopAndReleasePlayer(player)
      }
    }
    return release
  }

  private fun isCurrentPreviewGeneration(generation: Long): Boolean =
    synchronized(previewLock) { previewGeneration == generation }

  private fun installPreviewRelease(
    release: () -> Unit,
    generation: Long,
    finished: AtomicBoolean
  ): Boolean = synchronized(previewLock) {
    if (previewGeneration == generation && !finished.get()) {
      activePreviewRelease = release
      true
    } else {
      false
    }
  }

  private fun stopAndReleasePlayer(player: MediaPlayer) {
    try {
      if (player.isPlaying) player.stop()
    } catch (_: IllegalStateException) {
      // Ignore already-stopped or uninitialized media player.
    }
    try {
      player.release()
    } catch (_: IllegalStateException) {
      // Ignore release after teardown error.
    }
  }
}
