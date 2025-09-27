// api/webhook.js
import crypto from "crypto";

export const config = {
  api: {
    // On lit le "raw body" pour vérifier la signature Shopify
    bodyParser: false,
  },
};

// Lit le corps brut (Buffer) de la requête (obligatoire pour HMAC Shopify)
async function getRawBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks);
}

export default async function handler(req, res) {
  try {
    if (req.method !== "POST") return res.status(405).send("Method not allowed");

    const SHOPIFY_SECRET   = process.env.SHOPIFY_WEBHOOK_SECRET; // Obligatoire
    const SHOPIFY_TOKEN    = process.env.SHOPIFY_ADMIN_TOKEN;    // Optionnel (recommandé, read_orders)
    const SHOP_URL         = process.env.SHOPIFY_STORE_URL;      // ex: ma-boutique.myshopify.com
    const OMNI_API_KEY     = process.env.OMNISEND_API_KEY;       // Obligatoire pour Omnisend

    if (!SHOPIFY_SECRET) {
      console.error("Missing env SHOPIFY_WEBHOOK_SECRET");
      return res.status(500).send("Server not configured");
    }
    if (!OMNI_API_KEY) {
      console.error("Missing env OMNISEND_API_KEY");
      return res.status(500).send("Server not configured");
    }
    if (!SHOP_URL) {
      console.error("Missing env SHOPIFY_STORE_URL");
      return res.status(500).send("Server not configured");
    }

    // 1) Signature HMAC Shopify sur le raw body
    const rawBody = await getRawBody(req);
    const hmac    = req.headers["x-shopify-hmac-sha256"];
    const digest  = crypto.createHmac("sha256", SHOPIFY_SECRET).update(rawBody).digest("base64");
    if (digest !== hmac) {
      console.error("Invalid HMAC");
      return res.status(401).send("Unauthorized");
    }

    // 2) Parse JSON du FulfillmentEvent
    const ev = JSON.parse(rawBody.toString("utf8"));
    // ev contient typiquement: status, fulfillment_id, order_id, tracking_number, happened_at, etc.
    if (ev?.status !== "delivered") {
      // On accepte le webhook mais on n'agit que sur 'delivered'
      return res.status(200).send("Ignored (not delivered)");
    }

    // 3) Récupérer l'order_id (normalement présent). Sinon, fallback: lire la Fulfillment pour obtenir order_id
    let orderId = ev.order_id;
    if (!orderId && ev.fulfillment_id && SHOPIFY_TOKEN) {
      try {
        const f = await fetch(
          `https://${SHOP_URL}/admin/api/2025-07/fulfillments/${ev.fulfillment_id}.json`,
          { headers: { "X-Shopify-Access-Token": SHOPIFY_TOKEN } }
        ).then(r => r.json());
        orderId = f?.fulfillment?.order_id;
      } catch (e) {
        console.error("Failed to fetch fulfillment:", e);
      }
    }
    if (!orderId) {
      console.warn("No order_id available, skipping");
      return res.status(200).send("No order id");
    }

    // 4) Récupérer l'email client via l'API Orders (recommandé)
    let email = null;
    if (SHOPIFY_TOKEN) {
      try {
        const orderResp = await fetch(
          `https://${SHOP_URL}/admin/api/2025-07/orders/${orderId}.json`,
          { headers: { "X-Shopify-Access-Token": SHOPIFY_TOKEN } }
        ).then(r => r.json());
        email = orderResp?.order?.email || orderResp?.order?.customer?.email || null;
      } catch (e) {
        console.error("Failed to fetch order:", e);
      }
    }

    // 5) Si pas d'email, dernier recours (peu probable) : ignorer proprement
    if (!email) {
      console.warn("No email found; Omnisend custom event needs email. Skipping.");
      return res.status(200).send("No email");
    }

    // 6) Envoyer l'événement Custom à Omnisend (déclenchera le trigger après 1er reçu)
    const body = {
      eventID: "order_delivered",
      eventName: "Order Delivered",
      email,
      properties: {
        order_id: String(orderId),
        fulfillment_id: String(ev.fulfillment_id || ""),
        tracking_number: ev.tracking_number || null,
        delivered_at: ev.happened_at || ev.created_at || new Date().toISOString(),
      },
    };

    const omniResp = await fetch("https://api.omnisend.com/v3/events", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-API-KEY": OMNI_API_KEY,
      },
      body: JSON.stringify(body),
    });

    if (!omniResp.ok) {
      const txt = await omniResp.text().catch(() => "");
      console.error("Omnisend error:", omniResp.status, txt);
      // On renvoie 200 pour ne pas faire re-essayer Shopify indéfiniment, mais on log l'erreur
      return res.status(200).send("Omnisend error (logged)");
    }

    return res.status(200).send("Delivered event sent to Omnisend");
  } catch (err) {
    console.error("Webhook error:", err);
    // 200 pour éviter les retry agressifs de Shopify si c'est un cas non critique
    return res.status(200).send("Handled with error (logged)");
  }
}

