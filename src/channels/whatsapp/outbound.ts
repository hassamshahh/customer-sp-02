import type pg from "pg";
import { WHATSAPP_LIMITS } from "../../config/channels.ts";
import {
  PermanentSendError,
  SEND_TIMEOUT_MS,
  TransientSendError,
  type ChannelSender,
  type OutboundMessage,
  type SendResult,
} from "../types.ts";
import { whatsappCredentials } from "./credentials.ts";

// Meta Cloud API error codes. https://developers.facebook.com/docs/whatsapp/cloud-api/support/error-codes
const PERMANENT_CODES = new Map<number, string>([
  [131047, "outside_service_window"], // 24 hours since the customer's last message: needs a template
  [131026, "undeliverable"],
  [131051, "unsupported_message_type"],
  [133010, "number_not_registered"],
  [190, "credentials"],
  [10, "permission_denied"],
  [200, "permission_denied"],
  [131008, "missing_parameter"],
  [131009, "invalid_parameter"],
  [132000, "template_parameter_count"],
  [132001, "template_missing"],
  [132005, "template_text_too_long"],
  [132007, "template_policy"],
  [132012, "template_parameter_format"],
  [132015, "template_paused"],
  [132016, "template_disabled"],
  [131049, "marketing_limited"],
  [131050, "recipient_opted_out"],
]);

const TRANSIENT_CODES = new Set([4, 80007, 130429, 131000, 131016, 131053, 2]);

type GraphError = { message?: string; code?: number; error_subcode?: number; type?: string };
type GraphResponse = { messages?: { id?: string }[]; error?: GraphError };

// A WhatsApp text body is capped at 4096 characters. Cut on a word boundary and note it (a reply
// this long is an upstream bug: the model is told to stay short).
export function capBody(body: string, max: number = WHATSAPP_LIMITS.maxBodyChars): string {
  if (body.length <= max) return body;
  const keep = body.slice(0, max - 1);
  const cut = keep.lastIndexOf(" ");
  return `${(cut > max * 0.6 ? keep.slice(0, cut) : keep).trimEnd()}…`;
}

// Meta wants a bare international number: digits only, no "+", no spaces or dashes.
export function normalisePhone(handle: string): string {
  return handle.replace(/[^\d]/g, "");
}

// Meta only allows a free-form reply within 24 hours of the customer's last message.
export function isWithinServiceWindow(
  lastInboundAt: Date | null,
  now: Date = new Date(),
  windowHours: number = WHATSAPP_LIMITS.serviceWindowHours,
): boolean {
  if (!lastInboundAt) return false;
  return now.getTime() - lastInboundAt.getTime() <= windowHours * 3600_000;
}

export function graphUrl(phoneNumberId: string, version = WHATSAPP_LIMITS.graphApiVersion): string {
  return `https://graph.facebook.com/${version}/${encodeURIComponent(phoneNumberId)}/messages`;
}

export function classifyGraphError(status: number, error: GraphError | undefined): never {
  const code = error?.code;
  const detail = `${error?.message ?? "no message"} (HTTP ${status}, code ${code ?? "none"})`;

  if (code !== undefined && PERMANENT_CODES.has(code)) {
    throw new PermanentSendError(`WhatsApp will not send this message: ${detail}`, PERMANENT_CODES.get(code)!);
  }
  if (code !== undefined && TRANSIENT_CODES.has(code)) {
    throw new TransientSendError(`WhatsApp is unavailable: ${detail}`, "unavailable");
  }
  if (status === 401 || status === 403) {
    throw new PermanentSendError(`WhatsApp rejected our credentials: ${detail}`, "credentials");
  }
  if (status === 429 || status >= 500) {
    throw new TransientSendError(`WhatsApp is unavailable: ${detail}`, "unavailable");
  }
  // An unrecognised 4xx is treated as permanent: retrying a refused request just delays the handoff.
  throw new PermanentSendError(`WhatsApp rejected this message: ${detail}`, "rejected");
}

// A text message, or (with buttons) an interactive message with up to 3 reply buttons. Meta caps an
// interactive body at 1024 characters and a button title at 20.
export function whatsappMessagePayload(to: string, body: string, buttons: OutboundMessage["buttons"]) {
  if (buttons?.length) {
    return {
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to,
      type: "interactive",
      interactive: {
        type: "button",
        body: { text: capBody(body, 1024) },
        action: { buttons: buttons.slice(0, 3).map((b) => ({ type: "reply", reply: { id: b.id, title: b.title.slice(0, 20) } })) },
      },
    };
  }
  return { messaging_product: "whatsapp", recipient_type: "individual", to, type: "text", text: { preview_url: false, body: capBody(body) } };
}

export class WhatsAppSender implements ChannelSender {
  readonly channel = "whatsapp";

  constructor(
    private readonly db: pg.Pool,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  // The newest customer message in this conversation, which is what opens the service window.
  private async lastInboundAt(conversationId: string): Promise<Date | null> {
    const { rows } = await this.db.query<{ created_at: Date }>(
      "select created_at from messages where conversation_id = $1 and direction = 'inbound' order by created_at desc limit 1",
      [conversationId],
    );
    return rows[0] ? new Date(rows[0].created_at) : null;
  }

  async send(message: OutboundMessage): Promise<SendResult> {
    const { phoneNumberId, accessToken } = whatsappCredentials();
    const to = normalisePhone(message.customerHandle);
    if (!to) throw new PermanentSendError("The conversation has no usable phone number.", "bad_handle");

    if (!isWithinServiceWindow(await this.lastInboundAt(message.conversationId))) {
      throw new PermanentSendError(
        `WhatsApp only allows a reply within ${WHATSAPP_LIMITS.serviceWindowHours} hours of the customer's last ` +
          "message. This conversation needs a human, or a message template.",
        "outside_service_window",
      );
    }

    let response: Response;
    try {
      response = await this.fetchImpl(graphUrl(phoneNumberId), {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${accessToken}` },
        body: JSON.stringify(whatsappMessagePayload(to, message.body, message.buttons)),
        signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      });
    } catch (error) {
      throw new TransientSendError(`WhatsApp request failed: ${(error as Error).message}`, "network");
    }

    const body = (await response.json().catch(() => ({}))) as GraphResponse;

    if (response.ok && !body.error) {
      const id = body.messages?.[0]?.id?.trim();
      if (!id) throw new TransientSendError("WhatsApp accepted the message but returned no id.", "no_id");
      return { providerMessageId: id };
    }

    classifyGraphError(response.status, body.error);
  }
}
