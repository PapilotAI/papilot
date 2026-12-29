import { readdirSync, readFileSync } from "node:fs";
import { expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";
import type * as T from "../../../../src/share-contract.ts";
import * as contracts from "../../packages/contracts/src/shares.ts";
import { Failure } from "./core.ts";

const dir = new URL("../../../../tests/fixtures/share-contract/", import.meta.url);
const fixture = (file: string): unknown => JSON.parse(readFileSync(new URL(file, dir), "utf8"));

// Every exported type of src/share-contract.ts, checked against the schema of the same name.
type Contract = {
  ShareStatus: T.ShareStatus;
  ShareRect: T.ShareRect;
  ShareCommentKind: T.ShareCommentKind;
  ShareErrorCode: T.ShareErrorCode;
  ShareError: T.ShareError;
  ShareCreateRequest: T.ShareCreateRequest;
  ShareCreateResponse: T.ShareCreateResponse;
  SharePdf: T.SharePdf;
  ShareVersion: T.ShareVersion;
  ShareAuthorParticipantRef: T.ShareAuthorParticipantRef;
  ShareAuthorParticipant: T.ShareAuthorParticipant;
  ShareAuthorView: T.ShareAuthorView;
  ShareMark: T.ShareMark;
  SharePlace: T.SharePlace;
  ShareCommentState: T.ShareCommentState;
  SharePlacement: T.SharePlacement;
  SharePlacementsPut: T.SharePlacementsPut;
  ShareParticipantRef: T.ShareParticipantRef;
  ShareChange: T.ShareChange;
  ShareChangesResponse: T.ShareChangesResponse;
  ShareGuestVersion: T.ShareGuestVersion;
  ShareGuestView: T.ShareGuestView;
  ShareParticipantCreateRequest: T.ShareParticipantCreateRequest;
  ShareParticipantCreateResponse: T.ShareParticipantCreateResponse;
  ShareParticipantClaimResponse: T.ShareParticipantClaimResponse;
  ShareGuestCommentPut: T.ShareGuestCommentPut;
  ShareGuestPlacement: T.ShareGuestPlacement;
  ShareGuestComment: T.ShareGuestComment;
  ShareGuestCommentsResponse: T.ShareGuestCommentsResponse;
  ShareSendResponse: T.ShareSendResponse;
  ShareSignIn: T.ShareSignIn;
  ShareAccount: T.ShareAccount;
  ShareAccountView: T.ShareAccountView;
  ShareSessionCreateRequest: T.ShareSessionCreateRequest;
  ShareSessionCreateResponse: T.ShareSessionCreateResponse;
};
type Mutable<A> = A extends object ? { -readonly [K in keyof A]: Mutable<A[K]> } : A;
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type Mirrors = {
  [K in keyof Contract | keyof typeof contracts]: K extends keyof Contract & keyof typeof contracts
    ? Same<Mutable<(typeof contracts)[K]["Type"]>, Contract[K]>
    : false;
};
// Fails to compile when a schema is missing, extra or shaped differently from its type.
const mirrored: Mirrors[keyof Mirrors] extends true ? true : never = true;

it("round trips a fixture for every schema without dropping fields", () => {
  expect(mirrored).toBe(true);
  const covered = new Set<string>();
  for (const file of readdirSync(dir)) {
    const name = file.split(".")[0] as keyof typeof contracts;
    const schema: Schema.Codec<unknown, unknown> = contracts[name] as Schema.Codec<
      unknown,
      unknown
    >;
    const decoded = Schema.decodeUnknownSync(schema)(fixture(file), { onExcessProperty: "error" });
    expect(Schema.encodeSync(schema)(decoded), file).toEqual(fixture(file));
    covered.add(name);
  }
  expect(covered).toEqual(new Set(Object.keys(contracts)));
});

it("answers every error code with its status and the envelope of its fixture", async () => {
  const statuses: Record<T.ShareErrorCode, number> = {
    not_found: 404,
    revoked: 410,
    expired: 410,
    invalid_request: 400,
    too_large: 413,
    not_pdf: 400,
    hash_mismatch: 400,
    quota_exceeded: 429,
    rate_limited: 429,
    deleted: 409,
    upload_conflict: 409,
    signed_out: 401,
    sign_in_failed: 400,
  };
  expect(Object.keys(statuses)).toEqual([...contracts.ShareErrorCode.literals]);
  for (const code of contracts.ShareErrorCode.literals) {
    const response = new Failure({ code }).response();
    expect(response.status, code).toBe(statuses[code]);
    expect(await response.json()).toEqual(fixture("ShareError." + code + ".json"));
  }
});
