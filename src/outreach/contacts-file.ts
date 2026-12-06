// The contacts file `npm run contacts:import` reads: one contact per line, phone[,name]; a header
// line starting with "phone" is skipped.
export function parseContacts(text: string): { phone: string; name: string | null }[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !/^phone\b/i.test(line))
    .map((line) => {
      const [phone, ...rest] = line.split(",");
      return { phone: (phone ?? "").trim(), name: rest.join(",").trim() || null };
    });
}
