const config = require('../../config/env');
const DemoWhatsAppProvider = require('./DemoWhatsAppProvider');
const BaileysWhatsAppProvider = require('./BaileysWhatsAppProvider');
const WhatsAppSessionModel = require('../../models/whatsappSessionModel');
const SalespersonModel = require('../../models/salespersonModel');

class ConnectionManager {
  constructor() {
    // Select provider based on configuration: 'baileys' (Real Provider) or 'demo'
    const providerType = (config.whatsappProvider || 'baileys').toLowerCase();

    if (providerType === 'baileys') {
      this.provider = new BaileysWhatsAppProvider();
    } else {
      this.provider = new DemoWhatsAppProvider();
    }

    console.log(
      `[ConnectionManager] Initialized with active provider: "${this.provider.name}" (isDemo: ${this.provider.isDemo})`
    );
  }

  /**
   * Dynamically switch or set custom provider adapter
   * @param {Object} providerAdapter
   */
  setProvider(providerAdapter) {
    this.provider = providerAdapter;
    console.log(`[ConnectionManager] Active provider switched to: "${this.provider.name}"`);
  }

  /**
   * Get active provider instance
   */
  getProvider() {
    return this.provider;
  }

  /**
   * Non-blocking warm-up hook triggered on server boot
   */
  warmUp() {
    if (this.provider && typeof this.provider.warmVersionCache === 'function') {
      return Promise.resolve(this.provider.warmVersionCache()).catch(() => {});
    }
    return Promise.resolve();
  }

  /**
   * Initiate connection workflow for an active salesperson
   * @param {Object} salesperson
   */
  async initiateConnection(salesperson) {
    if (!salesperson.is_active) {
      throw new Error('Cannot initiate connection for an inactive salesperson.');
    }

    // Call provider adapter
    const result = await this.provider.initiateConnection(salesperson);

    // Non-managed providers (e.g. Demo) persist synchronously here; managed providers
    // use version-ordered async queues so stale API responses cannot overwrite newer states.
    if (!this.provider.hasManagedPersistence) {
      await WhatsAppSessionModel.upsertSession({
        salespersonId: salesperson.id,
        status: result.status,
        provider: result.provider,
        isDemo: result.isDemo,
        qrCode: result.qrCode,
        qrExpiresAt: result.qrExpiresAt,
        syncStatus: result.syncStatus || 'Waiting for device pairing',
        syncProgress: result.syncProgress || null,
        metadata: { initiatedBy: 'admin', phone: salesperson.phone_number },
      });

      await SalespersonModel.update(salesperson.id, {
        connection_status: result.status,
      });
    }

    return {
      ...result,
      salespersonId: salesperson.id,
      salespersonName: salesperson.name,
      phoneNumber: salesperson.phone_number,
      liveMonitoring: result.status === 'Connected',
    };
  }

  /**
   * Query connection status
   * @param {string} salespersonId
   */
  async getStatus(salespersonId) {
    const liveStatus = await this.provider.getConnectionStatus(salespersonId);

    // Status polling is read-only. State transitions are persisted by the provider itself, through its
    // ordered write queue and ownership fence. A GET must never write the session or salesperson rows.
    const dbSession = await WhatsAppSessionModel.findBySalespersonId(salespersonId);

    const effectiveSyncStatus = (dbSession?.sync_status === 'Waiting for device pairing' && liveStatus.status === 'Connected')
      ? (liveStatus.syncStatus || 'Waiting for history')
      : (dbSession?.sync_status || liveStatus.syncStatus || 'Waiting for device pairing');

    return {
      salespersonId,
      ...liveStatus,
      syncStatus: effectiveSyncStatus,
      syncProgress: dbSession?.sync_progress || liveStatus.syncProgress || null,
      liveMonitoring: liveStatus.status === 'Connected',
      supportsQRRefresh: this.provider.supportsQRRefresh(),
    };
  }

  /**
   * Query synchronization status and progress
   * @param {string} salespersonId
   */
  async getSyncStatus(salespersonId) {
    const statusData = await this.getStatus(salespersonId);
    let syncProgress = statusData.syncProgress || {};
    let syncStatus = statusData.syncStatus;

    try {
      const db = require('../../config/db');
      if (db.getStatus().connected) {
        const HistorySyncJobModel = require('../../models/historySyncJobModel');
        const MediaDownloadJobModel = require('../../models/mediaDownloadJobModel');
        const [jobStats, mediaStats] = await Promise.all([
          HistorySyncJobModel.getQueueStats(salespersonId),
          MediaDownloadJobModel.getPendingStats(salespersonId),
        ]);
        const pendingJobs = jobStats.pendingJobs + jobStats.processingJobs + jobStats.retryWaitJobs;
        syncProgress = {
          ...syncProgress,
          pendingJobs,
          failedJobs: jobStats.failedJobs,
          quarantinedJobs: jobStats.quarantinedJobs,
          durableStagedMessages: Math.max(syncProgress.durableStagedMessages || 0, jobStats.stagedMessages),
          pendingMedia: mediaStats.pendingMedia,
        };
        if (pendingJobs > 0) {
          syncProgress.historySyncCompleted = false;
          syncProgress.historyCoverage = 'partial';
          syncStatus = 'Processing history';
        }
      }
    } catch {
      // Non-fatal fallback to session snapshot
    }

    return {
      salespersonId,
      connectionStatus: statusData.status,
      syncStatus,
      syncProgress,
      liveMonitoring: statusData.liveMonitoring,
      lastSyncAt: syncProgress?.lastSyncAt || null,
    };
  }

  /**
   * Get active pairing QR code
   * @param {string} salespersonId
   */
  async getQRCode(salespersonId) {
    return this.provider.getQRCode(salespersonId);
  }

  /**
   * Refresh expired pairing QR code
   * @param {string} salespersonId
   */
  async refreshQRCode(salespersonId) {
    if (!this.provider.supportsQRRefresh()) {
      throw new Error(`Provider "${this.provider.name}" does not support manual QR refresh.`);
    }

    const result = await this.provider.refreshQRCode(salespersonId);

    if (!this.provider.hasManagedPersistence) {
      await WhatsAppSessionModel.upsertSession({
        salespersonId,
        status: result.status,
        provider: result.provider,
        isDemo: result.isDemo,
        qrCode: result.qrCode,
        qrExpiresAt: result.qrExpiresAt,
      });

      await SalespersonModel.update(salespersonId, {
        connection_status: result.status,
      });
    }

    return result;
  }

  /**
   * Terminate/disconnect connection
   * @param {string} salespersonId
   */
  async disconnect(salespersonId) {
    const result = await this.provider.disconnect(salespersonId);

    // Mark session as disconnected in database
    await WhatsAppSessionModel.markDisconnected(salespersonId);

    // Update salesperson status
    await SalespersonModel.update(salespersonId, {
      connection_status: 'Disconnected',
    });

    return result;
  }

  /**
   * Completely purge provider session, socket, and storage files for a salesperson
   * @param {string} salespersonId
   */
  async purgeSession(salespersonId) {
    if (this.provider && typeof this.provider.purgeSession === 'function') {
      await this.provider.purgeSession(salespersonId);
    }
  }

  /**
   * Recovers all active sessions on backend startup
   */
  async recoverSessions() {
    if (this.provider && typeof this.provider.recoverAllSessions === 'function') {
      return this.provider.recoverAllSessions();
    }
    return { recovered: 0, total: 0 };
  }

  /**
   * Gracefully close all provider sockets, flush pending auth writes & drain background queues during shutdown
   */
  async shutdown() {
    if (this.provider && typeof this.provider.shutdownAll === 'function') {
      return this.provider.shutdownAll();
    } else {
      const { flushAllCoordinators } = require('./AuthPersistenceCoordinator');
      const MessageHandler = require('./MessageHandler');
      await Promise.all([
        flushAllCoordinators().catch(() => {}),
        MessageHandler.shutdownQueues?.(),
      ]);
    }
  }
}

// Export singleton instance
module.exports = new ConnectionManager();
