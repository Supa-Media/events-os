/**
 * BackerGiftCodesModal — the giving desk's view of the backer thank-you gift:
 * a pool of one-time Shopify codes (one free item, shipping up to $10), one
 * handed to each backer on their first paid month. The pool is shared by every
 * chapter, so this is one screen whichever chapter the desk is looking at.
 *
 * Laid out in the order the desk works:
 *  1. Where things stand: codes left, given, waiting.
 *  2. Backers waiting for a code, and the button that emails them theirs —
 *     plus every current backer who CAN'T get one yet and why (no email on
 *     file, first month not paid), so no backer silently goes missing.
 *  3. Adding codes from Shopify: a fixed-height box (it scrolls inside, so the
 *     button under it never moves out of view) with a live count of what was
 *     pasted, using the same parser the server applies.
 *  4. The store link the email and backer page point at.
 *  5. Who has been given a code, collapsed.
 *
 * Every call re-checks the gate server-side (`backerGifts.ts`).
 */
import { useMemo, useState } from "react";
import {
  Alert,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  Text,
  TextInput,
  View,
} from "react-native";
import { useRouter } from "expo-router";
import { useMutation, useQuery } from "convex/react";
import { api } from "@events-os/convex/_generated/api";
import { MAX_IMPORT_CODES, parseGiftCodeLines } from "@events-os/shared";
import { Button, Icon, TextField } from "../ui";
import { colors } from "../../lib/theme";
import { alertError, errorMessage } from "../../lib/errors";

function confirm(title: string, message: string, ok: string): Promise<boolean> {
  if (Platform.OS === "web") {
    return Promise.resolve(globalThis.confirm?.(`${title}\n\n${message}`) ?? false);
  }
  return new Promise((resolve) => {
    Alert.alert(title, message, [
      { text: "Cancel", style: "cancel", onPress: () => resolve(false) },
      { text: ok, onPress: () => resolve(true) },
    ]);
  });
}

const plural = (n: number, one: string, many = `${one}s`) =>
  `${n} ${n === 1 ? one : many}`;

/** Live read of the paste box, with the server's own parser. */
function readPaste(text: string):
  | { kind: "empty" }
  | { kind: "error"; message: string }
  | { kind: "ok"; count: number; withShipping: number } {
  if (!text.trim()) return { kind: "empty" };
  try {
    const lines = parseGiftCodeLines(text);
    if (lines.length === 0) return { kind: "empty" };
    if (lines.length > MAX_IMPORT_CODES) {
      return {
        kind: "error",
        message: `That's ${lines.length} codes. Add at most ${MAX_IMPORT_CODES} at a time.`,
      };
    }
    return {
      kind: "ok",
      count: lines.length,
      withShipping: lines.filter((l) => l.shippingCode).length,
    };
  } catch (err) {
    return { kind: "error", message: err instanceof Error ? err.message : String(err) };
  }
}

function Stat({ label, value, warn }: { label: string; value: number; warn?: boolean }) {
  return (
    <View className="flex-1 rounded-lg border border-border bg-sunken px-3 py-2">
      <Text className="text-xs text-muted">{label}</Text>
      <Text className={`font-display text-xl ${warn ? "text-danger" : "text-ink"}`}>
        {value}
      </Text>
    </View>
  );
}

function SectionTitle({ children }: { children: string }) {
  return (
    <Text className="mb-2 mt-5 text-xs font-semibold uppercase tracking-wider text-muted">
      {children}
    </Text>
  );
}

export function BackerGiftCodesModal({ onClose }: { onClose: () => void }) {
  const router = useRouter();
  const summary = useQuery(api.backerGifts.giftCodeSummary, {});
  const importCodes = useMutation(api.backerGifts.importGiftCodes);
  const giveCodes = useMutation(api.backerGifts.giveCodesToWaitingBackers);
  const setShopUrl = useMutation(api.backerGifts.setGiftShopUrl);

  const [text, setText] = useState("");
  const paste = useMemo(() => readPaste(text), [text]);
  // Seeded from the loaded summary once, so a refetch never clobbers typing.
  const [shopUrl, setShopUrlDraft] = useState<string | null>(null);
  if (shopUrl === null && summary !== undefined) setShopUrlDraft(summary.shopUrl ?? "");
  const [busy, setBusy] = useState<"import" | "give" | "shop" | null>(null);
  // One result line per section, so a message shows next to what caused it.
  const [giveNote, setGiveNote] = useState<string | null>(null);
  const [importNote, setImportNote] = useState<string | null>(null);
  const [shopNote, setShopNote] = useState<string | null>(null);
  const [showGiven, setShowGiven] = useState(false);

  async function onImport() {
    if (paste.kind !== "ok") return;
    setBusy("import");
    setImportNote(null);
    try {
      const { added, skipped } = await importCodes({ text });
      setText("");
      setImportNote(
        `Added ${plural(added, "code")}.` +
          (skipped ? ` Skipped ${skipped} already loaded.` : ""),
      );
    } catch (err) {
      setImportNote(null);
      alertError(err);
    } finally {
      setBusy(null);
    }
  }

  async function onGive() {
    if (!summary) return;
    const n = Math.min(summary.waiting.length, summary.available);
    const ok = await confirm(
      "Email gift codes",
      `Email ${plural(n, "backer")} their gift code now?`,
      "Send",
    );
    if (!ok) return;
    setBusy("give");
    setGiveNote(null);
    try {
      const { given, stillWaiting } = await giveCodes({});
      setGiveNote(
        `Emailed ${plural(given, "code")}.` +
          (stillWaiting ? ` ${stillWaiting} still waiting: add more codes.` : ""),
      );
    } catch (err) {
      alertError(err);
    } finally {
      setBusy(null);
    }
  }

  async function onSaveShopUrl() {
    setBusy("shop");
    setShopNote(null);
    try {
      await setShopUrl({ shopUrl: shopUrl ?? "" });
      setShopNote(shopUrl?.trim() ? "Saved." : "Cleared.");
    } catch (err) {
      setShopNote(errorMessage(err));
    } finally {
      setBusy(null);
    }
  }

  function openDonor(donorId: string) {
    onClose();
    router.push(`/giving/donor/${donorId}` as never);
  }

  const shopDirty = summary !== undefined && (shopUrl ?? "").trim() !== (summary.shopUrl ?? "");
  const low = summary !== undefined && summary.available < summary.lowWater;

  return (
    <Modal visible transparent animationType="fade" onRequestClose={onClose}>
      <Pressable
        onPress={onClose}
        className="flex-1 items-center justify-center bg-ink/30 p-4"
      >
        <Pressable
          onPress={() => {}}
          className="max-h-full w-full max-w-lg overflow-hidden rounded-xl border border-border bg-raised shadow-pop"
        >
          <View className="flex-row items-start justify-between border-b border-border px-5 py-4">
            <View className="flex-1 pr-3">
              <Text className="font-display text-lg text-ink">Backer gift codes</Text>
              <Text className="mt-0.5 text-xs text-muted">
                One free item, with shipping covered up to $10, for every backer
                after their first paid month. Shared by every chapter.
              </Text>
            </View>
            <Pressable
              onPress={onClose}
              hitSlop={8}
              className="rounded-md p-1"
              accessibilityLabel="Close"
            >
              <Icon name="x" size={18} color={colors.muted} />
            </Pressable>
          </View>

          <ScrollView className="max-h-[75vh]" contentContainerClassName="px-5 pb-5 pt-1">
            {summary === undefined ? (
              <Text className="mt-4 text-sm text-muted">Loading…</Text>
            ) : (
              <>
                {/* 1 · Where things stand */}
                <View className="mt-4 flex-row gap-2">
                  <Stat label="Codes left" value={summary.available} warn={low} />
                  <Stat label="Given" value={summary.assigned.length} />
                  <Stat label="Waiting" value={summary.waiting.length} />
                </View>
                {low ? (
                  <Text className="mt-2 text-xs text-danger">
                    {summary.available === 0
                      ? "No codes left. Add more from Shopify below."
                      : "Running low. Make more codes in Shopify and add them below."}
                  </Text>
                ) : null}

                {/* 2 · Backers without a code */}
                <SectionTitle>Backers without a code</SectionTitle>
                {summary.waiting.length === 0 && summary.blocked.length === 0 ? (
                  <Text className="text-sm text-muted">
                    Every current backer has their code.
                  </Text>
                ) : null}

                {summary.waiting.length > 0 ? (
                  <View className="rounded-lg border border-border bg-sunken p-3">
                    {summary.waiting.map((w) => (
                      <Text key={w.email} className="py-0.5 text-sm text-ink">
                        {w.name} <Text className="text-muted">· {w.email}</Text>
                      </Text>
                    ))}
                    <View className="mt-3 flex-row flex-wrap items-center gap-3">
                      <Button
                        title={`Email ${plural(
                          Math.min(summary.waiting.length, summary.available),
                          "code",
                        )}`}
                        icon="send"
                        size="sm"
                        onPress={onGive}
                        loading={busy === "give"}
                        disabled={summary.available === 0 || busy !== null}
                      />
                      {summary.available === 0 ? (
                        <Text className="text-xs text-muted">Add codes first.</Text>
                      ) : summary.available < summary.waiting.length ? (
                        <Text className="text-xs text-muted">
                          Only {summary.available} left;{" "}
                          {summary.waiting.length - summary.available} will keep waiting.
                        </Text>
                      ) : null}
                    </View>
                  </View>
                ) : null}
                {giveNote ? <Text className="mt-2 text-sm text-ink">{giveNote}</Text> : null}

                {summary.blocked.length > 0 ? (
                  <View className="mt-2 rounded-lg border border-border p-3">
                    <Text className="mb-1 text-xs font-semibold text-muted">
                      Can't send yet
                    </Text>
                    {summary.blocked.map((b) => (
                      <View
                        key={b.donorId}
                        className="flex-row flex-wrap items-center justify-between gap-2 py-1"
                      >
                        <Text className="flex-1 text-sm text-ink">
                          {b.name}{" "}
                          <Text className="text-muted">
                            ·{" "}
                            {b.reason === "no_email"
                              ? "no email on file"
                              : "first month not paid yet; it sends when it is"}
                          </Text>
                        </Text>
                        {b.reason === "no_email" ? (
                          <Button
                            title="Add email"
                            size="sm"
                            variant="secondary"
                            onPress={() => openDonor(b.donorId)}
                          />
                        ) : null}
                      </View>
                    ))}
                  </View>
                ) : null}

                {/* 3 · Add codes */}
                <SectionTitle>Add codes from Shopify</SectionTitle>
                <Text className="mb-2 text-xs text-muted">
                  Paste one per line. If shipping has its own code, put it after a
                  comma: PWB-XXXX-XXXX,PWS-XXXX-XXXX
                </Text>
                {/* A plain fixed-height box rather than the auto-growing
                    TextField: 100 pasted lines scroll inside it, so the button
                    below stays put. */}
                <TextInput
                  value={text}
                  onChangeText={(v) => {
                    setText(v);
                    setImportNote(null);
                  }}
                  multiline
                  textAlignVertical="top"
                  autoCapitalize="characters"
                  autoCorrect={false}
                  spellCheck={false}
                  placeholder={"PWB-7Q2K-X9MD\nPWB-4HTR-2LPA"}
                  placeholderTextColor={colors.faint}
                  accessibilityLabel="Codes from Shopify"
                  style={{ height: 140 }}
                  className="rounded-md border border-border-strong bg-raised px-3 py-2.5 font-mono text-sm text-ink"
                />
                <View className="mt-2 flex-row flex-wrap items-center gap-3">
                  <Button
                    title={paste.kind === "ok" ? `Add ${plural(paste.count, "code")}` : "Add codes"}
                    icon="plus"
                    size="sm"
                    onPress={onImport}
                    loading={busy === "import"}
                    disabled={paste.kind !== "ok" || busy !== null}
                  />
                  {paste.kind === "ok" ? (
                    <Text className="flex-1 text-xs text-muted">
                      {paste.withShipping === paste.count
                        ? "Each with a shipping code."
                        : paste.withShipping > 0
                          ? `${paste.withShipping} with a shipping code.`
                          : "No shipping codes."}
                    </Text>
                  ) : paste.kind === "error" ? (
                    <Text className="flex-1 text-xs text-danger">{paste.message}</Text>
                  ) : null}
                </View>
                {importNote ? (
                  <Text className="mt-2 text-sm text-ink">{importNote}</Text>
                ) : null}

                {/* 4 · Store link */}
                <SectionTitle>Store link</SectionTitle>
                <TextField
                  hint='Where "Choose your item" in the email and on the backer page goes.'
                  value={shopUrl ?? ""}
                  onChangeText={(v) => {
                    setShopUrlDraft(v);
                    setShopNote(null);
                  }}
                  autoCapitalize="none"
                  autoCorrect={false}
                  keyboardType="url"
                  placeholder="https://supply.publicworship.life"
                  accessibilityLabel="Store link"
                />
                <View className="flex-row items-center gap-3">
                  <Button
                    title="Save link"
                    size="sm"
                    variant="secondary"
                    onPress={onSaveShopUrl}
                    loading={busy === "shop"}
                    disabled={!shopDirty || busy !== null}
                  />
                  {shopNote ? (
                    <Text className="flex-1 text-xs text-muted">{shopNote}</Text>
                  ) : !shopDirty && summary.shopUrl ? (
                    <Text className="flex-1 text-xs text-muted">Saved.</Text>
                  ) : null}
                </View>

                {/* 5 · Given */}
                {summary.assigned.length > 0 ? (
                  <>
                    <Pressable
                      onPress={() => setShowGiven((s) => !s)}
                      className="mt-5 flex-row items-center gap-1"
                      accessibilityRole="button"
                    >
                      <Icon
                        name={showGiven ? "chevron-down" : "chevron-right"}
                        size={14}
                        color={colors.muted}
                      />
                      <Text className="text-xs font-semibold uppercase tracking-wider text-muted">
                        Given ({summary.assigned.length})
                      </Text>
                    </Pressable>
                    {showGiven ? (
                      <View className="mt-2 rounded-lg border border-border p-3">
                        {summary.assigned.map((a) => (
                          <Text key={a.code} className="py-0.5 text-sm text-ink">
                            {a.email} <Text className="text-muted">· {a.code}</Text>
                            {a.emailed ? "" : (
                              <Text className="text-muted"> · email pending</Text>
                            )}
                          </Text>
                        ))}
                      </View>
                    ) : null}
                  </>
                ) : null}
              </>
            )}
          </ScrollView>

          <View className="flex-row justify-end border-t border-border px-5 py-3">
            <Button title="Done" variant="secondary" onPress={onClose} />
          </View>
        </Pressable>
      </Pressable>
    </Modal>
  );
}
