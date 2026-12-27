import assert from "node:assert/strict";
import { test } from "node:test";
import { addonDevice } from "../lib/addon-device.ts";

const MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)";
test("the add-on advice fits the device", () => {
  assert.equal(addonDevice("Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/150.0 Mobile/15E148 Safari/604.1", 5), "phone"); // Chrome on iPhone
  assert.equal(addonDevice(`${MAC} Version/26.0 Safari/605.1.15`, 5), "phone"); // iPad
  assert.equal(addonDevice("Mozilla/5.0 (Linux; Android 16) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Mobile Safari/537.36", 5), "phone");
  assert.equal(addonDevice(`${MAC} Version/26.0 Safari/605.1.15`, 0), "browser");
  assert.equal(addonDevice("Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:150.0) Gecko/20100101 Firefox/150.0", 0), "browser");
  const edge = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36 Edg/159.0.0.0";
  assert.equal(addonDevice(edge, 0), "ok");
  assert.equal(addonDevice(edge, 10), "ok"); // a Windows laptop with a touch screen
});
