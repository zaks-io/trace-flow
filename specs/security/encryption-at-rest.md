# Encryption At Rest

Trace Flow encrypts stored LLM request/response bodies before writing them to Cloudflare R2. For
the full system threat model, trust boundaries, and key isolation across Workers and Convex, see
[threat-model.md](./threat-model.md) and the
[Security boundaries](https://specs.trace-flow.dev/view/securityBoundaries/) diagram.

## Current Body Storage Path

`apps/proxy/src/delivery.ts` encrypts the request/response body inside each transient
`trace-deliveries/` envelope before releasing terminal response EOF, and `apps/proxy-consumer`
copies the opaque ciphertext to `bodies/{requestId}` without binding `BODY_ENCRYPTION_ROOT_KEY`:

```text
Client -> Proxy (encrypts body into R2 trace-deliveries/ envelope before EOF)
       -> Proxy Consumer (copies opaque ciphertext to bodies/{requestId}, no root key)
       -> Raw API (verifies Body Access Token + Convex recheck, decrypts bodies/{requestId})
```

The stored plaintext shape before encryption is:

```typescript
interface StoredBodiesPayload {
  requestBody: string | null;
  responseBody: string | null;
  truncated?: boolean;
}
```

The persisted object shape is `EncryptedStoredBodiesPayload` from `packages/types/src/storage.ts`:

```typescript
interface EncryptedStoredBodiesPayload {
  v: 1;
  alg: 'AES-GCM';
  kdf: 'HKDF-SHA-256';
  kid: string;
  orgId: string;
  iv: string;
  data: string;
}
```

R2 custom metadata stores `orgId` so the API Worker can enforce organization ownership before serving
the object.

## Encryption Design

Encryption lives in `packages/utils/src/crypto.ts`.

- algorithm: AES-256-GCM
- key derivation: HKDF-SHA-256
- root secret: `BODY_ENCRYPTION_ROOT_KEY`
- write key id: `BODY_ENCRYPTION_KEY_ID`, defaulting to `v1`
- key context: organization id and key id
- authenticated data: envelope metadata plus the R2 object key

The Proxy validates `BODY_ENCRYPTION_ROOT_KEY` up front (`assertBodyEncryptionRootKey`) and refuses
to serve requests when the root encryption key is missing or malformed. During capture, the
response `TransformStream` (`apps/proxy/src/streaming/capture.ts`) withholds the final byte and
transport EOF until the encrypted `trace-deliveries/` envelope persists in R2; storage failures
fail the stream instead of silently dropping traces.

## Other Encrypted Surfaces

- **Agent Consumer staging (`AGENT_DELIVERY_ENCRYPTION_ROOT_KEY`):** `apps/agent-consumer` uses the
  same AES-256-GCM / HKDF-SHA-256 primitive with a separate production root key to encrypt
  transient agent fact deliveries in `AGENT_DELIVERIES` (`packages/utils/src/agent-delivery.ts`).
- **Convex database fields (`CONVEX_FIELD_ENCRYPTION_KEY`):** `packages/convex/lib/fieldEncryption.ts`
  encrypts sensitive control-plane fields (`mcp.auth0RefreshToken`,
  `costAlertChannels.webhook.secret`, and `costAlertChannels.webhook.header`) using AES-256-GCM and
  HKDF-SHA-256 with purpose- and binding-scoped AAD (`enc:v1:`).

## Read Path

Encryption always binds to `bodies/{requestId}`, including for objects under `bodies-unlimited/`.

`apps/api/src/bodies.ts` reads `bodies/{requestId}`, or the caller's own `bodies-unlimited/{orgId}/{requestId}`, and:

1. parses the R2 object
2. verifies the encrypted envelope org matches R2 metadata
3. requires `BODY_ENCRYPTION_ROOT_KEY`
4. decrypts with the key id recorded in the envelope
5. parses the decrypted `StoredBodiesPayload`
6. applies organization membership and visibility-window checks before returning the body

The API Worker still logs and parses a legacy plaintext fallback for old objects. New Proxy writes are
encrypted.

## Key Rotation

Changing `BODY_ENCRYPTION_KEY_ID` rotates the HKDF context for new writes while allowing old objects
to decrypt because the envelope records `kid`.

Changing `BODY_ENCRYPTION_ROOT_KEY` is a breaking rotation with the current single-root design. Old
objects cannot be decrypted with a new root until a future multi-root lookup exists. Prefer key-id
rotation unless there is a root-key incident.

## Tests

Current coverage lives in:

- `packages/utils/src/crypto.test.ts`
- `apps/proxy/src/__tests__/delivery.test.ts`
- `apps/proxy/src/__tests__/startup.test.ts`
- `apps/proxy/src/__tests__/streaming/capture.test.ts`
- `apps/proxy/src/__tests__/index.test.ts`
- `apps/api/src/__tests__/bodies.test.ts`
- `packages/convex/__tests__/fieldEncryption.test.ts`
