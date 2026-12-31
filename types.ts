export interface FileAttachment {
  name: string;
  type: string;
  size?: number;
  base64?: string;
  dataUrl?: string;
}

export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;

/** Runtime guard: `size` is enforced, not merely declared. */
export function isFileAttachment(value: unknown): value is FileAttachment {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  if (typeof v.name !== 'string' || v.name.length === 0 || v.name.length > 255) return false;
  if (typeof v.type !== 'string' || v.type.length > 128) return false;
  if (v.size !== undefined &&
      (typeof v.size !== 'number' || !Number.isFinite(v.size) || v.size < 0 || v.size > MAX_ATTACHMENT_BYTES)) {
    return false;
  }
  if (v.base64 !== undefined && (typeof v.base64 !== 'string' || v.base64.length > MAX_ATTACHMENT_BYTES * 1.4)) return false;
  if (v.dataUrl !== undefined && (typeof v.dataUrl !== 'string' || v.dataUrl.length > MAX_ATTACHMENT_BYTES * 1.4)) return false;
  return true;
}

export interface TaskExecutePayload {
  agent: string;
  /** Untrusted caller input: validate before use, never assume a shape. */
  input: unknown;
  environment: string;
  background?: boolean;
  stream?: boolean;
  previous_interaction_id?: string;
}

export interface AntigravityError {
  type: string;
  message: string;
  status?: number;
}
