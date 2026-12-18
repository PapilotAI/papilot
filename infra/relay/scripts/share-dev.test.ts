import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "@effect/vitest";
import { SHARE_LIMITS, type ShareCreateResponse } from "../../../src/share-contract.ts";
import { createShareDev } from "./share-dev.ts";

it("resets the development owner quota on restart while keeping existing links usable", async () => {
  const data = await mkdtemp(join(tmpdir(), "papilot-share-quota-"));
  const origin = "http://127.0.0.1:8791";
  const create = () =>
    new Request(origin + "/v1/client/shares", {
      method: "POST",
      headers: { authorization: "Bearer papilot-share-dev" },
      body: JSON.stringify({ title: "Draft" }),
    });
  try {
    const first = await createShareDev(data, origin);
    let linkToken: string;
    try {
      const created = await first.fetch(create());
      expect(created.status).toBe(201);
      linkToken = ((await created.json()) as ShareCreateResponse).linkToken;
      for (let i = 1; i < SHARE_LIMITS.sharesPerAccount; i++)
        expect((await first.fetch(create())).status).toBe(201);
      expect((await first.fetch(create())).status).toBe(429);
    } finally {
      await first.close();
    }

    const second = await createShareDev(data, origin);
    try {
      expect((await second.fetch(create())).status).toBe(201);
      const view = await second.fetch(
        new Request(origin + "/api/s/share", {
          headers: { "X-Share-Token": linkToken },
        }),
      );
      expect(view.status).toBe(200);
    } finally {
      await second.close();
    }
  } finally {
    await rm(data, { recursive: true, force: true });
  }
}, 20000);
