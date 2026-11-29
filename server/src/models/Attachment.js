import mongoose from 'mongoose';
import tenantPlugin from './plugins/tenantPlugin.js';

/**
 * A small file kept in the database (an expense receipt photo or PDF).
 *
 * The API runs on serverless hosts whose disk is wiped between requests, so
 * files the business must keep live here, not on disk. Photos are shrunk in
 * the browser before upload; the size cap keeps each one well under the
 * MongoDB document limit.
 */
const attachmentSchema = new mongoose.Schema(
  {
    kind: { type: String, enum: ['EXPENSE_RECEIPT'], default: 'EXPENSE_RECEIPT', index: true },
    filename: { type: String, default: 'file', trim: true, maxlength: 200 },
    mime: { type: String, required: true },
    size: { type: Number, default: 0 },
    data: { type: Buffer, required: true, select: false },
    uploadedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { timestamps: true }
);

attachmentSchema.plugin(tenantPlugin);

const Attachment = mongoose.models.Attachment || mongoose.model('Attachment', attachmentSchema);
export default Attachment;
