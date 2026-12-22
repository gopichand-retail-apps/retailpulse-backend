import { z } from 'zod';
import { readJsonBody } from './http-utils.mjs';
import { PASSPHRASE_LIMITS } from './identity.mjs';

const signInSchema = z
  .object({
    profileId: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/),
    passphrase: z.string().min(1).max(PASSPHRASE_LIMITS.maximum),
  })
  .strict();

function publicSubject(subject) {
  return {
    id: subject.subjectId,
    name: subject.name,
    role: subject.role,
    storeIds: subject.storeIds,
    capabilities: subject.capabilities,
  };
}

export async function postSession({ complete, request, model, accessService, requestId, setSubject }) {
  const parsed = signInSchema.safeParse(await readJsonBody(request, model.validation.maximumRequestBytes));
  if (!parsed.success) {
    complete(400, {
      error: { code: 'INVALID_SIGN_IN', message: model.copy.errors.invalidRequest, requestId },
    });
    return;
  }
  const { accessToken, expiresAt, idleExpiresAt, subject } = await accessService.signIn(parsed.data);
  setSubject(subject.subjectId);
  complete(201, { data: { accessToken, expiresAt, idleExpiresAt, subject: publicSubject(subject) } });
}

export function deleteSession({ completeEmpty, accessService, principal }) {
  accessService.signOut(principal);
  completeEmpty(204);
}

export function getMe({ complete, principal }) {
  complete(200, {
    data: {
      subject: publicSubject(principal),
      expiresAt: principal.expiresAt,
      idleExpiresAt: principal.idleExpiresAt,
    },
  });
}
