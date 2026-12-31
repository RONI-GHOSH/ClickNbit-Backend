const express = require('express');
const router = express.Router();
const { verifyAdmin } = require("../middleware/verifyAdmin");
const analyticsController = require('../controllers/analytics.controller');

/**
 * @route   GET /api/analytics and /api/analytics/overview
 * @desc    Get total registered users, new registrations, and active users (DAU, WAU, MAU, real-time)
 * @access  Admin Protected
 */
router.get('/', verifyAdmin, analyticsController.getOverview);
router.get('/overview', verifyAdmin, analyticsController.getOverview);

/**
 * @route   GET /api/analytics/daily
 * @desc    Get day-by-day active user count trend (?days=30)
 * @access  Admin Protected
 */
router.get('/daily', verifyAdmin, analyticsController.getDailyActiveTrend);

/**
 * @route   GET /api/analytics/weekly
 * @desc    Get week-by-week active user count trend (?weeks=12)
 * @access  Admin Protected
 */
router.get('/weekly', verifyAdmin, analyticsController.getWeeklyActiveTrend);

/**
 * @route   GET /api/analytics/registrations
 * @desc    Get day-by-day new user registration trend (?days=30)
 * @access  Admin Protected
 */
router.get('/registrations', verifyAdmin, analyticsController.getRegistrationTrend);

module.exports = router;
