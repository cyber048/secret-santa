import crypto from 'node:crypto';

/**
 * Generates a random 1-to-1 Secret Santa assignment (derangement) using
 * Sattolo's algorithm so every participant gives to one unique recipient
 * and no one is assigned to themselves.
 *
 * @param {string[]} participantIds
 * @returns {Record<string, string>} Map of giverId -> recipientId
 */
export function generateSecretSantaAssignments(participantIds) {
  if (!Array.isArray(participantIds) || participantIds.length < 2) {
    throw new Error('At least 2 participants are required for Secret Santa.');
  }

  const unique = new Set(participantIds);
  if (unique.size !== participantIds.length) {
    throw new Error('Participant IDs must be unique.');
  }

  const recipients = [...participantIds];
  for (let i = recipients.length - 1; i > 0; i--) {
    const j = crypto.randomInt(0, i); // 0 <= j < i guarantees no fixed points
    [recipients[i], recipients[j]] = [recipients[j], recipients[i]];
  }

  const assignments = {};
  for (let i = 0; i < participantIds.length; i++) {
    assignments[participantIds[i]] = recipients[i];
  }
  return assignments;
}
