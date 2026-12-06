import type { CrmContact, CrmConversationEntry, CrmSync } from "../../core/types.ts";

// A stand-in CRM for tests and `npm run demo`: contacts found by phone or email, like HubSpot.
export class FakeCrm implements CrmSync {
  contacts: (CrmContact & { id: string; tags: string[] })[] = [];
  notes: { id: string; contactId: string; entry: CrmConversationEntry }[] = [];
  failNext: Error | null = null;
  down: Error | null = null;

  private check() {
    if (this.down) throw this.down;
    if (this.failNext) {
      const e = this.failNext;
      this.failNext = null;
      throw e;
    }
  }

  async upsertContact(contact: CrmContact, knownId?: string | null) {
    this.check();
    const found =
      (knownId && this.contacts.find((c) => c.id === knownId)) ||
      (contact.phone && this.contacts.find((c) => c.phone === contact.phone)) ||
      (contact.email && this.contacts.find((c) => c.email === contact.email)) ||
      null;
    if (found) {
      Object.assign(found, Object.fromEntries(Object.entries(contact).filter(([, v]) => v)));
      return { id: found.id, created: false };
    }
    const id = `crm-${this.contacts.length + 1}`;
    this.contacts.push({ ...contact, id, tags: [] });
    return { id, created: true };
  }

  async logConversation(contactId: string, entry: CrmConversationEntry) {
    this.check();
    const id = `note-${this.notes.length + 1}`;
    this.notes.push({ id, contactId, entry });
    return { id };
  }

  async setTags(contactId: string, tags: string[]) {
    this.check();
    const c = this.contacts.find((x) => x.id === contactId);
    if (c) c.tags = [...new Set([...c.tags, ...tags])];
  }

  async ping() {
    this.check();
  }
}
