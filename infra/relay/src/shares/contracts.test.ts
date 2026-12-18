import { readdirSync, readFileSync } from "node:fs";
import { expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";
import * as contracts from "../../packages/contracts/src/shares.ts";

it("round trips the shared request, response and error fixtures without dropping fields", () => {
  const dir = new URL("../../../../tests/fixtures/share-contract/", import.meta.url);
  const covered = new Set<string>();
  for (const file of readdirSync(dir)) {
    const name = file.split(".")[0] as keyof typeof contracts;
    const schema: Schema.Codec<unknown, unknown> = contracts[name] as Schema.Codec<
      unknown,
      unknown
    >;
    const fixture = JSON.parse(readFileSync(new URL(file, dir), "utf8"));
    const decoded = Schema.decodeUnknownSync(schema)(fixture, { onExcessProperty: "error" });
    expect(Schema.encodeSync(schema)(decoded), file).toEqual(fixture);
    covered.add(name);
  }
  expect(covered).toEqual(new Set(Object.keys(contracts).filter((name) => name !== "ShareRect")));
});
