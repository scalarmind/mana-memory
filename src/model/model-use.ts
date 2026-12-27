// Mana Memory: this module stands in for a module of the hosted service.
// It keeps the names the open modules import and gives the one-person behavior.
// Mana Memory counts no model use: no plan meters it.
export function noteModelRequest(): void {}

export function noteModelResponse(_written?: boolean): void {}

// A send to a model outside the host has no ledger in Mana Memory, so the send
// fails closed: no line, no send.
export type ModelSendSurface = 'chat' | 'embeddings';

export type ModelSend = {
  readonly provider: 'remote';
  readonly model: string;
  readonly host: string;
  readonly surface: ModelSendSurface;
  readonly bytes: number;
};

export type ModelSendLedger = (send: ModelSend) => Promise<void>;

export class ModelSendNotRecordedError extends Error {
  constructor() {
    super('Mana did not send the request to the remote model: it could not record the send.');
    this.name = 'ModelSendNotRecordedError';
  }
}

export async function recordModelSend(_send: ModelSend): Promise<void> {
  throw new ModelSendNotRecordedError();
}
