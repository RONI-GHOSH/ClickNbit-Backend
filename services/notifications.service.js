const db = require("../config/db");
const admin = require("../config/firebaseAdmin");

const POLL_INTERVAL_MS = 30 * 1000;
// If the server was down, don't push something that is this late.
const MAX_LATE_MINUTES = 60;
// A row still "sending" after this long means the process died mid-send.
const STUCK_MINUTES = 10;

let tableReady = null;

/** Creates the table on first use, so a deploy needs no manual migration. */
function ensureTable() {
  if (!tableReady) {
    tableReady = db
      .query(`
        -- Two servers starting together would otherwise race to create it
        SELECT pg_advisory_xact_lock(748213905);
        CREATE TABLE IF NOT EXISTS scheduled_notifications (
          id SERIAL PRIMARY KEY,
          news_id INTEGER REFERENCES news(news_id) ON DELETE CASCADE,
          title VARCHAR(200) NOT NULL,
          body VARCHAR(500) NOT NULL DEFAULT '',
          image_url TEXT,
          scheduled_at TIMESTAMPTZ NOT NULL,
          status VARCHAR(20) NOT NULL DEFAULT 'scheduled'
            CHECK (status IN ('scheduled', 'sending', 'sent', 'failed', 'cancelled')),
          error TEXT,
          created_by INTEGER,
          claimed_at TIMESTAMPTZ,
          sent_at TIMESTAMPTZ,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE INDEX IF NOT EXISTS idx_scheduled_notifications_status_time
          ON scheduled_notifications (status, scheduled_at);
      `)
      .catch((error) => {
        tableReady = null; // try again on the next call
        throw error;
      });
  }
  return tableReady;
}

/** Push to every device. Without newsId, tapping it just opens the app. */
function buildMessage({ newsId, title, body, imageUrl }) {
  const data = { title, body: body || "" };
  if (newsId) {
    data.news_id = String(newsId);
    data.is_reel = "true";
  }

  return {
    topic: "all",
    notification: {
      title,
      ...(body ? { body } : {}),
      ...(imageUrl ? { image: imageUrl } : {}),
    },
    android: {
      notification: {
        ...(imageUrl ? { imageUrl } : {}),
        priority: "high",
        icon: "ic_stat_logo_outlined",
        channelId: "high_channel_v2",
        sound: "notification_sound",
        visibility: "public",
      },
    },
    data,
  };
}

/** Sends one row that has already been claimed (status = 'sending'). */
async function deliver(row) {
  try {
    let imageUrl = row.image_url;

    if (row.news_id) {
      const { rows } = await db.query(
        "SELECT content_url, is_active FROM news WHERE news_id = $1",
        [row.news_id]
      );
      if (!rows[0] || !rows[0].is_active) {
        throw new Error("The article is no longer active");
      }
      imageUrl = imageUrl || rows[0].content_url;
    }

    await admin.messaging().send(
      buildMessage({
        newsId: row.news_id,
        title: row.title,
        body: row.body,
        imageUrl,
      })
    );
  } catch (error) {
    console.error(`Scheduled notification ${row.id} failed:`, error.message);
    await db.query(
      `UPDATE scheduled_notifications
       SET status = 'failed', error = $2, updated_at = NOW() WHERE id = $1`,
      [row.id, error.message]
    );
    return false;
  }

  await db.query(
    `UPDATE scheduled_notifications
     SET status = 'sent', sent_at = NOW(), updated_at = NOW() WHERE id = $1`,
    [row.id]
  );
  if (row.news_id) {
    await db.query("UPDATE news SET is_notified = TRUE WHERE news_id = $1", [
      row.news_id,
    ]);
  }
  return true;
}

/**
 * Sends everything that is due. Safe to run from several server instances and
 * the cron endpoint at once: each row is claimed by exactly one of them.
 */
async function processDueNotifications() {
  await ensureTable();

  // Never resend these automatically: the push may already have gone out.
  await db.query(
    `UPDATE scheduled_notifications
     SET status = 'failed', updated_at = NOW(),
         error = 'Interrupted while sending. It may have been delivered.'
     WHERE status = 'sending' AND claimed_at < NOW() - $1 * INTERVAL '1 minute'`,
    [STUCK_MINUTES]
  );
  await db.query(
    `UPDATE scheduled_notifications
     SET status = 'failed', updated_at = NOW(),
         error = 'Missed: the server was not running at the scheduled time.'
     WHERE status = 'scheduled' AND scheduled_at < NOW() - $1 * INTERVAL '1 minute'`,
    [MAX_LATE_MINUTES]
  );

  const result = { sent: 0, failed: 0 };
  // Claim one at a time so a slow send never leaves others looking stuck.
  for (;;) {
    const { rows } = await db.query(
      `UPDATE scheduled_notifications
       SET status = 'sending', claimed_at = NOW(), updated_at = NOW()
       WHERE id = (
         SELECT id FROM scheduled_notifications
         WHERE status = 'scheduled' AND scheduled_at <= NOW()
         ORDER BY scheduled_at
         LIMIT 1
         FOR UPDATE SKIP LOCKED
       )
       RETURNING *`
    );
    if (!rows[0]) return result;
    (await deliver(rows[0])) ? result.sent++ : result.failed++;
  }
}

function startNotificationScheduler() {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await processDueNotifications();
    } catch (error) {
      console.error("Notification scheduler error:", error.message);
    } finally {
      running = false;
    }
  };
  tick();
  setInterval(tick, POLL_INTERVAL_MS);
}

module.exports = {
  ensureTable,
  buildMessage,
  deliver,
  processDueNotifications,
  startNotificationScheduler,
};
