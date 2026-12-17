import { Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { DeviceToken, DeviceTokenDocument } from '../customer-app/schemas/device-token.schema.js';
import { FirebaseService } from '../firebase/firebase.service.js';
import type { ComplaintDocument, ComplaintStatus } from './schemas/complaint.schema.js';

const MAX_DEVICES_PER_ACCOUNT = 10;
const BODY_MAX = 150;

const STATUS_TEXT: Record<ComplaintStatus, string> = {
  in_review: 'is being looked at',
  open: 'is open',
  rejected: 'was rejected',
  resolved: 'is resolved',
};

/**
 * Push notifications about complaints. FCM data: { kind: 'complaint',
 * complaintRef, recordRef, status }. Never throws: a failed push never fails
 * the request.
 */
@Injectable()
export class ComplaintNotifier {
  private readonly logger = new Logger(ComplaintNotifier.name);

  constructor(
    @InjectModel(DeviceToken.name) private readonly deviceTokenModel: Model<DeviceTokenDocument>,
    private readonly firebase: FirebaseService,
  ) {}

  /** A customer complained to a shop. Shops have no push tokens yet, so nothing is sent. */
  async newForShop(complaint: ComplaintDocument): Promise<void> {
    this.logger.debug(`Complaint ${complaint.ref} sent to shop ${complaint.shopId?.toString()}: no shop push channel`);
  }

  /** The shop or Kaapy replied to, or changed the status of, someone's complaint. */
  async handled(complaint: ComplaintDocument, handlerName: string, reply: string | undefined, statusChanged: boolean): Promise<void> {
    try {
      // Shops (raisers of Kaapy complaints) have no push tokens yet.
      if (complaint.raisedBy !== 'customer' || !complaint.accountId) return;
      const title = statusChanged
        ? `Your complaint ${STATUS_TEXT[complaint.status]}`
        : `${handlerName} replied to your complaint`;
      const text = reply ?? `${handlerName}: your complaint about ${complaint.recordRef} ${STATUS_TEXT[complaint.status]}.`;
      const body = reply ? `${handlerName}: ${text}` : text;
      await this.pushToAccount(complaint.accountId, {
        body: body.length > BODY_MAX ? `${body.slice(0, BODY_MAX - 1)}…` : body,
        data: { complaintRef: complaint.ref ?? '', kind: 'complaint', recordRef: complaint.recordRef, status: complaint.status },
        title,
      });
    } catch {
      this.logger.warn('Complaint push failed');
    }
  }

  private async pushToAccount(accountId: Types.ObjectId, message: { title: string; body: string; data: Record<string, string> }) {
    if (!this.firebase.isConfigured) return;
    const devices = await this.deviceTokenModel
      .find({ accountId })
      .sort({ updatedAt: -1 })
      .limit(MAX_DEVICES_PER_ACCOUNT)
      .select('token')
      .lean()
      .exec();
    if (devices.length === 0) return;
    const result = await this.firebase.sendToTokens(
      devices.map((device) => device.token),
      message,
    );
    if (result.invalidTokens.length > 0) {
      await this.deviceTokenModel.deleteMany({ token: { $in: result.invalidTokens } }).exec();
    }
  }
}
