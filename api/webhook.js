import crypto from "crypto";

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).send("Method not allowed");
  }

  const SHOPIFY_SECRET = process.env.SHOPIFY_WEBHOOK_SECRET;
  const SHOPIFY_TOKEN = process.env.SHOPIFY_ADMIN_TOKEN;
  const SHOP_URL = process.env.SHOPIFY_STORE_URL; // ex: ma-boutique.myshopify.com
  const OMNI_API_KEY = process.env.OMNISEND_API_KEY;

  // Vérification HMAC Shopify
  const hmac = req.headers["x-shopify-hmac-sha256"];
  const digest = crypto
    .createHmac("sha256", SHOPIFY_SECRET)
    .update(req.rawBody || JSON.stringify(req.body), "utf8")
    .digest("base64");
  if (digest !== hmac) {
    return res.status(401).send("Unauthorized");
  }

  const ev = req.body; // payload FulfillmentEvent
  if (ev?.status !== "delivered") {
    return res.status(200).send("Not delivered");
  }

  let orderId = ev.order_id;
  if (!orderId && ev.fulfillment_id) {
    const f = await fetch(
      `https://${SHOP_URL}/admin/api/2025-07/fulfillments/${ev.fulfillment_id}.json`,
      {
        headers: { "X-Shopify-Access-Token": SHOPIFY_TOKEN },
      }
    ).then((r) => r.json());
    orderId = f?.fulfillment?.order_id;
  }

  if (!orderId) return res.status(200).send("No order id");

  // Charger la commande pour trouver l’email
  const order = await fetch(
    `https://${SHOP_URL}/admin/api/2025-07/orders/${orderId}.json`,
    {
      headers: { "X-Shopify-Access-Token": SHOPIFY_TOKEN },
    }
  ).then((r) => r.json());

  const email = order?.order?.email || order?.order?.customer?.email;
  if (!email) return res.status(200).send("No email");

  // Envoyer l’event à Omnisend
  await fetch("https://api.omnisend.com/v3/events", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-API-KEY": OMNI_API_KEY,
    },
    body: JSON.stringify({
      eventID: "order_delivered",
      eventName: "Order Delivered",
      email,
      properties: {
        order_id: String(orderId),
        fulfillment_id: String(ev.fulfillment_id || ""),
        tracking_number: ev.tracking_number || null,
        delivered_at:
          ev.happened_at || ev.created_at || new Date().toISOString(),
      },
    }),
  });

  res.status(200).send("Delivered event sent to Omnisend");
}

// Important pour que Shopify ne coupe pas le body
export const config = {
  api: {
    bodyParser: {
      sizeLimit: "1mb",
    },
  },
};
