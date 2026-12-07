const express = require('express');
const MediaController = require('../controllers/mediaController');
const { authenticateToken, verifyMediaTicket } = require('../middleware/authMiddleware');
const { validateUUID } = require('../middleware/validateUUID');

const router = express.Router();

// Media is embedded by <img>, <audio> and <video> from the frontend origin, which can differ from the API origin.
// Helmet's default same-origin Cross-Origin-Resource-Policy would block those loads. Access control is unchanged:
// every route still requires a bearer token or a media ticket.
router.use((req, res, next) => {
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  next();
});

// POST /api/media/:mediaId/ticket
// Generate short-lived (5 min) scoped ticket for browser media playback
router.post(
  '/:mediaId/ticket',
  validateUUID('mediaId'),
  authenticateToken,
  MediaController.issueTicket
);

// GET /api/media/:mediaId
// Streams private media attachment via Authorization header OR ?ticket=<scopedTicket>
router.get(
  '/:mediaId',
  validateUUID('mediaId'),
  verifyMediaTicket,
  MediaController.getMedia
);

module.exports = router;
