const fs = require('fs');
const path = require('path');
const db = require('../config/db');
const SalespersonModel = require('../models/salespersonModel');
const ConnectionManager = require('../services/whatsapp/ConnectionManager');
const MediaService = require('../services/media/mediaService');

/**
 * List all salespersons with optional search and status filtering
 * GET /api/salespersons
 */
async function listSalespersons(req, res, next) {
  try {
    const { search, status, is_active } = req.query;

    let isActiveBool = undefined;
    if (is_active === 'true') isActiveBool = true;
    if (is_active === 'false') isActiveBool = false;

    const salespersons = await SalespersonModel.findAll({
      search,
      connectionStatus: status,
      isActive: isActiveBool,
    });

    return res.status(200).json({
      success: true,
      count: salespersons.length,
      data: salespersons,
    });
  } catch (error) {
    next(error);
  }
}

/**
 * Get single salesperson by ID
 * GET /api/salespersons/:id
 */
async function getSalespersonById(req, res, next) {
  try {
    const { id } = req.params;
    const salesperson = await SalespersonModel.findById(id);

    if (!salesperson) {
      return res.status(404).json({
        success: false,
        message: 'Salesperson not found.',
      });
    }

    return res.status(200).json({
      success: true,
      data: salesperson,
    });
  } catch (error) {
    next(error);
  }
}

/**
 * Create a new salesperson
 * POST /api/salespersons
 */
async function createSalesperson(req, res, next) {
  try {
    const { name, phone_number, email, connection_status } = req.body;

    // Check for duplicate phone number
    const existing = await SalespersonModel.findByPhoneNumber(phone_number);
    if (existing) {
      return res.status(409).json({
        success: false,
        message: `A salesperson with phone number "${phone_number}" already exists (${existing.name}).`,
        code: 'DUPLICATE_PHONE_NUMBER',
      });
    }

    const created = await SalespersonModel.create({
      name,
      phoneNumber: phone_number,
      email,
      connectionStatus: connection_status || 'Not Connected',
    });

    return res.status(201).json({
      success: true,
      message: 'Salesperson registered successfully.',
      data: created,
    });
  } catch (error) {
    // Catch PostgreSQL unique constraint violation (code 23505)
    if (error.code === '23505') {
      return res.status(409).json({
        success: false,
        message: 'A salesperson with this phone number already exists.',
        code: 'DUPLICATE_PHONE_NUMBER',
      });
    }
    next(error);
  }
}

/**
 * Update an existing salesperson
 * PATCH /api/salespersons/:id
 */
async function updateSalesperson(req, res, next) {
  try {
    const { id } = req.params;
    const existing = await SalespersonModel.findById(id);

    if (!existing) {
      return res.status(404).json({
        success: false,
        message: 'Salesperson not found.',
      });
    }

    // Check if updating phone number causes duplicate with another salesperson
    if (req.sanitizedFields.phone_number && req.sanitizedFields.phone_number !== existing.phone_number) {
      const duplicate = await SalespersonModel.findByPhoneNumber(req.sanitizedFields.phone_number, id);
      if (duplicate) {
        return res.status(409).json({
          success: false,
          message: `Phone number "${req.sanitizedFields.phone_number}" is already assigned to salesperson "${duplicate.name}".`,
          code: 'DUPLICATE_PHONE_NUMBER',
        });
      }
    }

    // Fail closed: deactivation stops the live WhatsApp socket first. If it cannot be stopped, the
    // salesperson is NOT marked inactive, so the admin sees the error instead of silent continued monitoring.
    if (req.sanitizedFields.is_active === false && existing.is_active) {
      await ConnectionManager.disconnect(id);
    }

    const updated = await SalespersonModel.update(id, req.sanitizedFields);

    return res.status(200).json({
      success: true,
      message: 'Salesperson updated successfully.',
      data: updated,
    });
  } catch (error) {
    if (error.code === '23505') {
      return res.status(409).json({
        success: false,
        message: 'A salesperson with this phone number already exists.',
        code: 'DUPLICATE_PHONE_NUMBER',
      });
    }
    next(error);
  }
}

/**
 * Soft-delete or completely purge a salesperson and all their data
 * DELETE /api/salespersons/:id(?purge=true)
 */
async function deleteSalesperson(req, res, next) {
  try {
    const { id } = req.params;
    const { purge } = req.query;
    const existing = await SalespersonModel.findById(id);

    if (!existing) {
      return res.status(404).json({
        success: false,
        message: 'Salesperson not found.',
      });
    }

    if (purge === 'true') {
      // 1. Purge active WhatsApp socket and session credentials on disk
      await ConnectionManager.purgeSession(id);

      // 2. Remove any associated media (private R2 objects and local files)
      let mediaPurgeFailures = 0;
      try {
        const mediaRes = await db.query(
          `SELECT DISTINCT ma.id, ma.file_path, ma.storage_provider, ma.storage_key
           FROM messages m
           JOIN media_attachments ma ON ma.id = m.media_id
           WHERE m.salesperson_id = $1`,
          [id]
        );
        for (const row of mediaRes.rows) {
          if (row.storage_provider === 'r2') {
            // Private R2 object: delete by stored key (errors are counted, never logged with keys or content)
            try { await MediaService.deleteStoredObject(row); } catch { mediaPurgeFailures++; }
          } else if (row.file_path) {
            // Same resolver as media serving, so purge honours WA_MEDIA_STORAGE_DIR (e.g. a Railway volume)
            const fullPath = MediaService.getStoragePath(row.file_path);
            if (fs.existsSync(fullPath)) {
              try { fs.unlinkSync(fullPath); } catch {}
            }
          }
        }
      } catch (mediaErr) {
        console.warn('[DeleteSalesperson] Media purge notice:', mediaErr.message);
      }
      if (mediaPurgeFailures > 0) {
        console.warn(`[DeleteSalesperson] ${mediaPurgeFailures} stored media object(s) could not be deleted from object storage.`);
      }

      // 3. Delete salesperson from PostgreSQL (cascades to whatsapp_sessions, customers, conversations, messages)
      const purged = await SalespersonModel.hardDelete(id);

      return res.status(200).json({
        success: true,
        message: `Salesperson "${existing.name}" and all associated chats, customers, and data have been completely removed.`,
        data: purged,
        purged: true,
      });
    }

    // Stop the live socket before the row is marked deleted (fail closed: on error the row is left unchanged)
    await ConnectionManager.disconnect(id);
    const deactivated = await SalespersonModel.softDelete(id);
    const MessageHandler = require('../services/whatsapp/MessageHandler');
    MessageHandler.cancelSalespersonQueues?.(id, 'salesperson_deactivated');

    return res.status(200).json({
      success: true,
      message: `Salesperson "${existing.name}" has been deactivated. Historical records preserved.`,
      data: deactivated,
      purged: false,
    });
  } catch (error) {
    next(error);
  }
}

/**
 * Record or withdraw the account owner monitoring authorization.
 * POST /api/salespersons/:id/monitoring-authorization  { authorized: boolean, basis?: string }
 * Authorization is recorded explicitly by an admin. Withdrawal stops the live socket first (fail closed).
 */
async function setMonitoringAuthorization(req, res, next) {
  try {
    const { id } = req.params;
    const { authorized, basis } = req.body || {};
    if (typeof authorized !== 'boolean') {
      return res.status(400).json({ success: false, message: 'authorized must be true or false.' });
    }
    if (authorized && (typeof basis !== 'string' || basis.trim().length < 10 || basis.trim().length > 500)) {
      return res.status(400).json({ success: false, code: 'AUTHORIZATION_BASIS_REQUIRED', message: 'Describe how the account owner authorized monitoring (10-500 characters).' });
    }

    const existing = await SalespersonModel.findById(id);
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Salesperson not found.' });
    }

    if (!authorized) {
      await ConnectionManager.disconnect(id);
    }
    const updated = await SalespersonModel.setMonitoringAuthorization(id, {
      authorized,
      by: req.user?.id || null,
      basis: authorized ? basis.trim() : null,
    });

    return res.status(200).json({
      success: true,
      message: authorized ? 'Monitoring authorization recorded.' : 'Monitoring authorization withdrawn and live connection stopped.',
      data: updated,
    });
  } catch (error) {
    next(error);
  }
}

module.exports = {
  setMonitoringAuthorization,
  listSalespersons,
  getSalespersonById,
  createSalesperson,
  updateSalesperson,
  deleteSalesperson,
};

