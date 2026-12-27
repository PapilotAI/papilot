import { createHash } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "@effect/vitest";
import {
  SHARE_HEADER_LINK,
  SHARE_HEADER_PARTICIPANT,
  SHARE_HEADER_PDF_PAGES,
  SHARE_HEADER_PDF_SHA256,
  SHARE_LIMITS,
  type ShareCreateResponse,
  type ShareGuestCommentsResponse,
  type ShareParticipantCreateResponse,
} from "../../../src/share-contract.ts";
import { createShareDev } from "./share-dev.ts";

const origin = "http://127.0.0.1:8791";
const pdf = "%PDF-1.7 development";
const sha = (bytes: string) => createHash("sha256").update(bytes).digest("hex");
const create = (bearer = "papilot-share-dev") =>
  new Request(origin + "/v1/client/shares", {
    method: "POST",
    headers: { authorization: "Bearer " + bearer },
    body: JSON.stringify({ title: "Draft" }),
  });

it("keeps links, PDFs and comments across restarts and gives each run a new development owner", async () => {
  const data = await mkdtemp(join(tmpdir(), "papilot-share-dev-"));
  const stored = () => readdir(join(data, "objects"), { recursive: true });
  try {
    const first = await createShareDev(data, origin);
    let link: Record<string, string>;
    let reviewer: Record<string, string>;
    try {
      expect((await first.fetch(create("not-the-development-bearer"))).status).toBe(401);
      const created = await first.fetch(create());
      expect(created.status).toBe(201);
      const share = (await created.json()) as ShareCreateResponse;
      expect(share.shareOrigin).toBe(origin);
      expect(share.linkUrl.startsWith(origin + "/s/#")).toBe(true);
      link = { [SHARE_HEADER_LINK]: share.linkUrl.slice((origin + "/s/#").length) };

      const upload = (announced: string) =>
        first.fetch(
          new Request(origin + "/api/author/shares/" + share.shareId + "/pdf", {
            method: "PUT",
            headers: {
              authorization: "Bearer " + share.authorKey,
              "content-length": String(pdf.length),
              [SHARE_HEADER_PDF_SHA256]: announced,
              [SHARE_HEADER_PDF_PAGES]: "1",
            },
            body: pdf,
          }),
        );
      // Bytes that do not match the announced hash leave no file behind.
      expect((await upload(sha("another file"))).status).toBe(400);
      expect(await stored()).toEqual([share.shareId]);
      expect((await upload(sha(pdf))).status).toBe(200);
      expect(await stored()).toContain(join(share.shareId, sha(pdf)));

      const joined = await first.fetch(
        new Request(origin + "/api/s/participants", {
          method: "POST",
          headers: link,
          body: JSON.stringify({ displayName: "Ada" }),
        }),
      );
      const { participantToken } = (await joined.json()) as ShareParticipantCreateResponse;
      reviewer = { ...link, [SHARE_HEADER_PARTICIPANT]: participantToken };
      const saved = await first.fetch(
        new Request(origin + "/api/s/comments/" + crypto.randomUUID(), {
          method: "PUT",
          headers: reviewer,
          body: JSON.stringify({
            kind: null,
            page: 0,
            rect: [0, 0, 1, 1],
            rects: [],
            quote: "",
            body: "Kept",
          }),
        }),
      );
      expect(saved.status).toBe(201);

      // Each of these waits for its PDF, so it holds room for the largest one.
      const { storedBytesPerAccount, pdfBytes } = SHARE_LIMITS;
      for (let i = 0; i < Math.floor((storedBytesPerAccount - pdf.length) / pdfBytes); i++)
        expect((await first.fetch(create())).status).toBe(201);
      expect((await first.fetch(create())).status).toBe(429);
    } finally {
      await first.close();
    }

    const second = await createShareDev(data, origin);
    try {
      expect((await second.fetch(create())).status).toBe(201);
      const file = await second.fetch(new Request(origin + "/api/s/pdf", { headers: link }));
      expect(file.status).toBe(200);
      expect(await file.text()).toBe(pdf);
      const list = await second.fetch(
        new Request(origin + "/api/s/comments", { headers: reviewer }),
      );
      const { participant, comments } = (await list.json()) as ShareGuestCommentsResponse;
      expect(participant.displayName).toBe("Ada");
      expect(comments.map((comment) => comment.body)).toEqual(["Kept"]);
      // A path that cannot be decoded names no file.
      expect((await second.fetch(new Request(origin + "/s/%zz.js"))).status).toBe(404);
    } finally {
      await second.close();
    }
  } finally {
    await rm(data, { recursive: true, force: true });
  }
}, 120000);

it("refuses to run in production", async () => {
  const before = process.env.NODE_ENV;
  process.env.NODE_ENV = "production";
  try {
    await expect(
      createShareDev(join(tmpdir(), "papilot-share-dev-unused"), origin),
    ).rejects.toThrow("disabled in production");
  } finally {
    if (before === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = before;
  }
});
