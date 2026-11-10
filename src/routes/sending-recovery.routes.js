const express = require("express");
const { asyncRoute } = require("../utils/errors");

function sendingRecoveryRoutes({ sendingRecovery }) {
  const r = express.Router();
  r.get(
    "/repricer/sending-recovery",
    asyncRoute(async (req, res) => {
      res.set("Cache-Control", "no-store");
      res.json({ status: "ok", data: await sendingRecovery.list(req.query) });
    }),
  );
  r.post(
    "/repricer/sending-recovery/preview",
    asyncRoute(async (req, res) => {
      res.set("Cache-Control", "no-store");
      res.json({ status: "ok", data: await sendingRecovery.preview(req.body) });
    }),
  );
  // Deliberately no reconcile/apply endpoint until outcome semantics and
  // cross-process executor exclusion are supported.
  return r;
}

module.exports = { sendingRecoveryRoutes };
