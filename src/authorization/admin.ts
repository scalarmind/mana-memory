// Mana Memory: this module stands in for a module of the hosted service.
// It keeps the names the open modules import and gives the one-person behavior.
import type { AuthorizationAction } from './vocabulary.ts';
import type { RequesterVector } from './types.ts';

export const ADMIN_ACTION: AuthorizationAction = 'review_access';

export function isOrgAdmin(requester: RequesterVector): boolean {
  return requester.allowedActions.includes(ADMIN_ACTION);
}
