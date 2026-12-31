const express = require("express");
const router = express.Router();
const jwt = require("jsonwebtoken");
const db = require("../config/db");
const { ensureTable, deliver } = require("../services/notifications.service");

const STATUSES = ["scheduled", "sending", "sent", "failed", "cancelled"];

// App users get tokens signed with the same secret, but only admin tokens
// carry a role. These routes push to every device, so require one.
const verifyAdmin = (req, res, next) => {
  const token = req.headers.authorization?.split(" ")[1];
  if (!token) {
    return res
      .status(401)
      .json({ success: false, message: "Access denied. No token provided." });
  }
  try {
    req.admin = jwt.verify(token, process.env.JWT_SECRET);
  } catch (error) {
    return res.status(401).json({ success: false, message: "Invalid token." });
  }
  if (!req.admin.role) {
    return res
      .status(403)
      .json({ success: false, message: "Admin access required." });
  }
  next();
};

const handle = (fn) => async (req, res) => {
  try {
    await ensureTable();
    await fn(req, res);
  } catch (error) {
    console.error("Notifications error:", error);
    res.status(500).json({ success: false, message: "Server error" });
  }
};

const fail = (res, status, message) =>
  res.status(status).json({ success: false, message });

const parseId = (value) => {
  const id = Number(value);
  return Number.isInteger(id) && id > 0 && id <= 2147483647 ? id : null;
};

/** Returns { error } or the cleaned { title, body, image_url, scheduled_at }. */
function parseInput(input = {}, { sendNow = false } = {}) {
  const text = (value) => (typeof value === "string" ? value.trim() : "");
  const title = text(input.title);
  const body = text(input.body);
  const image_url = text(input.image_url) || null;

  if (!title) return { error: "Title is required" };
  if (title.length > 200) return { error: "Title must be 200 characters or less" };
  if (body.length > 500) return { error: "Message must be 500 characters or less" };
  if (image_url && !/^https?:\/\/\S+$/i.test(image_url)) {
    return { error: "Image must be a valid http(s) URL" };
  }
  if (sendNow) return { title, body, image_url, scheduled_at: new Date() };

  // A time without an offset would silently be read in the server's time zone.
  const when = text(input.scheduled_at);
  const scheduled_at = new Date(when);
  if (!/T.*(Z|[+-]\d{2}:?\d{2})$/i.test(when) || isNaN(scheduled_at)) {
    return { error: "scheduled_at must be an ISO date-time with a time zone" };
  }
  if (scheduled_at <= new Date()) {
    return { error: "Scheduled time must be in the future" };
  }
  return { title, body, image_url, scheduled_at };
}

// List: ?status=scheduled&page=1&limit=20
router.get("/", verifyAdmin, handle(async (req, res) => {
  const { status } = req.query;
  if (status && !STATUSES.includes(status)) {
    return fail(res, 400, "Invalid status");
  }
  const page = Math.max(1, parseInt(req.query.page) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 20));
  const where = status ? "WHERE s.status = $1" : "";
  const params = status ? [status] : [];

  const [list, count] = await Promise.all([
    db.query(
      `SELECT s.id, s.news_id, s.title, s.body, s.image_url, s.scheduled_at,
              s.status, s.error, s.sent_at, s.created_at,
              n.title AS news_title, a.name AS created_by_name
       FROM scheduled_notifications s
       LEFT JOIN news n ON n.news_id = s.news_id
       LEFT JOIN admins a ON a.admin_id = s.created_by
       ${where}
       ORDER BY s.scheduled_at ${status === "scheduled" ? "ASC" : "DESC"}, s.id
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, limit, (page - 1) * limit]
    ),
    db.query(
      `SELECT COUNT(*)::int AS total FROM scheduled_notifications s ${where}`,
      params
    ),
  ]);

  res.json({
    success: true,
    data: list.rows,
    pagination: { page, limit, total: count.rows[0].total },
  });
}));

// Create. With send_now: true it goes out immediately and is kept in history.
router.post("/", verifyAdmin, handle(async (req, res) => {
  const sendNow = req.body.send_now === true;
  const input = parseInput(req.body, { sendNow });
  if (input.error) return fail(res, 400, input.error);

  let newsId = null;
  if (req.body.news_id != null && req.body.news_id !== "") {
    newsId = parseId(req.body.news_id);
    const news = newsId
      ? await db.query("SELECT is_active FROM news WHERE news_id = $1", [newsId])
      : { rows: [] };
    if (!news.rows[0]) return fail(res, 404, "News not found");
    if (!news.rows[0].is_active) return fail(res, 400, "This article is not active");
  }

  const { rows } = await db.query(
    `INSERT INTO scheduled_notifications
       (news_id, title, body, image_url, scheduled_at, created_by, status, claimed_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     RETURNING *`,
    [
      newsId,
      input.title,
      input.body,
      input.image_url,
      input.scheduled_at,
      parseId(req.admin.id),
      sendNow ? "sending" : "scheduled",
      sendNow ? input.scheduled_at : null,
    ]
  );

  if (sendNow && !(await deliver(rows[0]))) {
    return fail(res, 502, "Failed to send notification");
  }
  res.status(201).json({
    success: true,
    message: sendNow ? "Notification sent" : "Notification scheduled",
    data: { ...rows[0], status: sendNow ? "sent" : "scheduled" },
  });
}));

// Edit. Editing a failed or cancelled one schedules it again.
router.put("/:id", verifyAdmin, handle(async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return fail(res, 404, "Notification not found");
  const input = parseInput(req.body);
  if (input.error) return fail(res, 400, input.error);

  const { rows } = await db.query(
    `UPDATE scheduled_notifications
     SET title = $2, body = $3, image_url = $4, scheduled_at = $5,
         status = 'scheduled', error = NULL, claimed_at = NULL, updated_at = NOW()
     WHERE id = $1 AND status IN ('scheduled', 'failed', 'cancelled')
     RETURNING *`,
    [id, input.title, input.body, input.image_url, input.scheduled_at]
  );
  if (!rows[0]) return notChangeable(res, id);
  res.json({ success: true, message: "Notification updated", data: rows[0] });
}));

router.post("/:id/cancel", verifyAdmin, handle(async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return fail(res, 404, "Notification not found");
  const { rows } = await db.query(
    `UPDATE scheduled_notifications
     SET status = 'cancelled', updated_at = NOW()
     WHERE id = $1 AND status = 'scheduled'
     RETURNING *`,
    [id]
  );
  if (!rows[0]) return notChangeable(res, id);
  res.json({ success: true, message: "Notification cancelled", data: rows[0] });
}));

async function notChangeable(res, id) {
  const { rows } = await db.query(
    "SELECT status FROM scheduled_notifications WHERE id = $1",
    [id]
  );
  return rows[0]
    ? fail(res, 409, `This notification is already ${rows[0].status}`)
    : fail(res, 404, "Notification not found");
}

module.exports = router;
