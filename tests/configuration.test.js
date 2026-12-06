import assert from "node:assert/strict";
import test from "node:test";
import { REQUEST_TIMEOUT_RANGE, configuration } from "../src/bridge.js";

const env = { PROOFLINE_TOKEN: "token" };

test("the request timeout defaults to 35 seconds", () => {
  assert.equal(configuration(env).timeout, 35_000);
  assert.deepEqual(REQUEST_TIMEOUT_RANGE, { min: 35_000, max: 600_000 });
});

test("the request timeout accepts whole milliseconds within the range", () => {
  for (const [raw, expected] of [["35000", 35_000], ["120000", 120_000], ["600000", 600_000]]) {
    assert.equal(configuration({ ...env, PROOFLINE_REQUEST_TIMEOUT_MS: raw }).timeout, expected);
  }
});

test("the request timeout refuses values outside the range or not written as an integer", () => {
  for (const raw of ["", "abc", "34999", "600001", "1e5", "60000.0", "+60000", "60000 ", "Infinity"]) {
    assert.throws(() => configuration({ ...env, PROOFLINE_REQUEST_TIMEOUT_MS: raw }),
      { category: "configuration: invalid PROOFLINE_REQUEST_TIMEOUT_MS" }, JSON.stringify(raw));
  }
});
