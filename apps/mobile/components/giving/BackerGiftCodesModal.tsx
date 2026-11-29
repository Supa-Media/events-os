/**
 * BackerGiftCodesModal — the giving desk's view of the backer thank-you gift:
 * a pool of one-time Shopify codes (one free item, shipping up to $10), one
 * handed to each backer on their first paid month.
 *
 * Four things here: the store link the email and portal send backers to, how
 * many codes are left, who is waiting for one (current backers who never had
 * one, or who arrived while the pool was empty), and a box to paste a new
 * batch from Shopify. "Give codes" emails every waiting
 * backer their code, so it asks first. Every call re-checks the gate
 * server-side (`backerGifts.ts`, `requirePortalAdmin`).
 */
import { useState } from "react";
import { Alert, Modal, Platform, Pressable, ScrollView, Text, View } from "react-native";
import { useMutation, useQuery } from "convex/react";
import { api } from "@events-os/convex/_generated/api";
import { Button, Icon, TextField } from "../ui";
import { colors } from "../../lib/theme";
import { alertError } from "../../lib/errors";

function confirm(message: string): Promise<boolean> {
  if (Platform.OS === "web") {
    return Promise.resolve(globalThis.confirm?.(message) ?? false);
  }
  return new Promise((resolve) => {
    Alert.alert("Give codes", message, [
      { text: "Cancel", style: "cancel", onPress: () => resolve(false) },
      { text: "Send", onPress: () => resolve(true) },
    ]);
  });
}

export function BackerGiftCodesModal({ onClose }: { onClose: () => void }) {
  const summary = useQuery(api.backerGifts.giftCodeSummary, {});
  const importCodes = useMutation(api.backerGifts.importGiftCodes);
  const giveCodes = useMutation(api.backerGifts.giveCodesToWaitingBackers);
  const setShopUrl = useMutation(api.backerGifts.setGiftShopUrl);
  const [text, setText] = useState("");
  // Seeded from the loaded summary once, so a refetch never clobbers typing.
  const [shopUrl, setShopUrlDraft] = useState<string | null>(null);
  if (shopUrl === null && summary !== undefined) setShopUrlDraft(summary.shopUrl ?? "");
  const [busy, setBusy] = useState<"import" | "give" | "shop" | null>(null);
  const [note, setNote] = useState<string | null>(null);

  async function onImport() {
    setBusy("import");
    setNote(null);
    try {
      const { added, skipped } = await importCodes({ text });
      setText("");
      setNote(
        `Added ${added} code${added === 1 ? "" : "s"}` +
          (skipped ? `, skipped ${skipped} already loaded.` : "."),
      );
    } catch (err) {
      alertError(err);
    } finally {
      setBusy(null);
    }
  }

  async function onSaveShopUrl() {
    setBusy("shop");
    setNote(null);
    try {
      await setShopUrl({ shopUrl: shopUrl ?? "" });
      setNote(shopUrl?.trim() ? "Store link saved." : "Store link cleared.");
    } catch (err) {
      alertError(err);
    } finally {
      setBusy(null);
    }
  }

  async function onGive() {
    if (!summary) return;
    const n = summary.waiting.length;
    const ok = await confirm(
      `Email a gift code to ${n} backer${n === 1 ? "" : "s"} now?`,
    );
    if (!ok) return;
    setBusy("give");
    setNote(null);
    try {
      const { given, stillWaiting } = await giveCodes({});
      setNote(
        `Sent ${given} code${given === 1 ? "" : "s"}.` +
          (stillWaiting ? ` ${stillWaiting} still waiting: load more codes.` : ""),
      );
    } catch (err) {
      alertError(err);
    } finally {
      setBusy(null);
    }
  }

  const low = summary !== undefined && summary.available < summary.lowWater;

  return (
    <Modal visible transparent animationType="fade" onRequestClose={onClose}>
      <Pressable
        onPress={onClose}
        className="flex-1 items-center justify-center bg-ink/30 p-6"
      >
        <Pressable
          onPress={() => {}}
          className="w-full max-w-lg overflow-hidden rounded-xl border border-border bg-raised shadow-pop"
        >
          <View className="flex-row items-center justify-between border-b border-border px-5 py-4">
            <Text className="font-display text-lg text-ink">Backer gift codes</Text>
            <Pressable onPress={onClose} hitSlop={8} className="rounded-md p-1">
              <Icon name="x" size={18} color={colors.muted} />
            </Pressable>
          </View>

          <ScrollView className="max-h-[70vh] px-5 py-4">
            <Text className="mb-3 text-xs text-muted">
              Every backer gets one Shopify code for a free item, with shipping
              covered up to $10, after their first paid month. It shows on their
              backer page and is emailed to them.
            </Text>

            {summary === undefined ? (
              <Text className="text-sm text-muted">Loading…</Text>
            ) : (
              <>
                <TextField
                  label="Store link"
                  hint='Where "Choose your item" in the email and on the backer page goes.'
                  value={shopUrl ?? ""}
                  onChangeText={setShopUrlDraft}
                  autoCapitalize="none"
                  autoCorrect={false}
                  keyboardType="url"
                  placeholder="https://shop.publicworship.life"
                />
                <View className="mb-4 flex-row">
                  <Button
                    title="Save link"
                    size="sm"
                    variant="secondary"
                    onPress={onSaveShopUrl}
                    loading={busy === "shop"}
                    disabled={busy !== null || (shopUrl ?? "") === (summary.shopUrl ?? "")}
                  />
                </View>

                <Text className={`mb-1 text-sm ${low ? "text-danger" : "text-ink"}`}>
                  {summary.available} code{summary.available === 1 ? "" : "s"} left
                  {low ? " — load more soon" : ""}
                </Text>
                <Text className="mb-3 text-sm text-ink">
                  {summary.assigned.length} given · {summary.waiting.length} waiting
                </Text>

                {summary.waiting.length > 0 ? (
                  <View className="mb-4 rounded-lg border border-border bg-sunken p-3">
                    <Text className="mb-2 text-xs font-semibold uppercase tracking-wider text-muted">
                      Waiting for a code
                    </Text>
                    {summary.waiting.slice(0, 20).map((w) => (
                      <Text key={w.email} className="text-sm text-ink">
                        {w.name} · {w.email}
                      </Text>
                    ))}
                    {summary.waiting.length > 20 ? (
                      <Text className="text-xs text-muted">
                        and {summary.waiting.length - 20} more
                      </Text>
                    ) : null}
                    <View className="mt-3 flex-row">
                      <Button
                        title="Give codes"
                        icon="gift"
                        size="sm"
                        onPress={onGive}
                        loading={busy === "give"}
                        disabled={summary.available === 0 || busy !== null}
                      />
                    </View>
                  </View>
                ) : null}

                <TextField
                  label="Add codes from Shopify"
                  hint='One per line. A second column ("code,shippingCode") if shipping has its own code.'
                  value={text}
                  onChangeText={setText}
                  multiline
                  numberOfLines={5}
                  autoCapitalize="characters"
                  autoCorrect={false}
                  placeholder={"PWB-7Q2K-X9MD\nPWB-4HTR-2LPA"}
                />
                <View className="mb-3 flex-row">
                  <Button
                    title="Add codes"
                    icon="plus"
                    size="sm"
                    variant="secondary"
                    onPress={onImport}
                    loading={busy === "import"}
                    disabled={text.trim().length === 0 || busy !== null}
                  />
                </View>

                {note ? <Text className="mb-3 text-sm text-ink">{note}</Text> : null}

                {summary.assigned.length > 0 ? (
                  <View className="rounded-lg border border-border p-3">
                    <Text className="mb-2 text-xs font-semibold uppercase tracking-wider text-muted">
                      Given
                    </Text>
                    {summary.assigned.map((a) => (
                      <Text key={a.code} className="text-sm text-ink">
                        {a.email} · {a.code}
                        {a.emailed ? "" : " · email pending"}
                      </Text>
                    ))}
                  </View>
                ) : null}
              </>
            )}
          </ScrollView>

          <View className="flex-row justify-end gap-2 border-t border-border px-5 py-4">
            <Button title="Done" variant="secondary" onPress={onClose} />
          </View>
        </Pressable>
      </Pressable>
    </Modal>
  );
}
