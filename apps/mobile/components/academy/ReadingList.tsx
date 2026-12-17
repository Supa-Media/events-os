import { useState } from "react";
import { Image, Linking, Pressable, Text, View } from "react-native";
import { useMutation, useQuery } from "convex/react";
import { api } from "@events-os/convex/_generated/api";
import { readingListProblems, type ReadingListBook } from "@events-os/shared";
import {
  Button,
  Card,
  EmptyState,
  Icon,
  type IconName,
  SectionHeader,
  TextField,
  ToastView,
} from "../ui";
import { MoveControls } from "./editor/EditorBits";
import { insertAt, moveItem, removeAt, replaceAt } from "./editor/listOps";
import { colors } from "../../lib/theme";
import { useActionRunner } from "../../lib/useActionToast";

const BLANK: ReadingListBook = { title: "", author: "", why: "" };

const LINK_INPUTS: {
  field: "coverUrl" | "printUrl" | "ebookUrl" | "audioUrl";
  label: string;
}[] = [
  { field: "coverUrl", label: "Cover picture link (optional)" },
  { field: "printUrl", label: "Buy the book (optional)" },
  { field: "ebookUrl", label: "Buy the ebook (optional)" },
  { field: "audioUrl", label: "Buy the audiobook (optional)" },
];

/**
 * The Academy's Reading view: the books leaders read so they share one
 * language. Everyone reads it; holders of the Edit Academy courses power get
 * "Edit list", which edits the whole list in place and saves it in one go.
 */
export function ReadingList() {
  const list = useQuery(api.academyReadingList.get, {});
  const [draft, setDraft] = useState<ReadingListBook[] | null>(null);

  if (list === undefined) return null;
  if (draft) {
    return <ReadingListEditor initial={draft} onDone={() => setDraft(null)} />;
  }

  return (
    <View>
      <SectionHeader
        title="Reading list"
        count={list.books.length}
        right={
          list.canEdit ? (
            <Button
              title="Edit list"
              icon="edit-2"
              size="sm"
              variant="secondary"
              onPress={() => setDraft(list.books)}
            />
          ) : undefined
        }
      />
      <Text className="-mt-1 mb-2.5 text-sm text-muted">
        Read these so we share the same words for leading, training and building
        systems.
      </Text>
      {list.books.length === 0 ? (
        <EmptyState icon="book-open" title="No books on the list yet." />
      ) : (
        <View className="gap-3">
          {list.books.map((book, i) => (
            <BookCard key={`${i}-${book.title}`} book={book} number={i + 1} />
          ))}
        </View>
      )}
    </View>
  );
}

const BUY_LINKS: { field: "printUrl" | "ebookUrl" | "audioUrl"; label: string; icon: IconName }[] = [
  { field: "printUrl", label: "Book", icon: "book" },
  { field: "ebookUrl", label: "Ebook", icon: "tablet" },
  { field: "audioUrl", label: "Audio", icon: "headphones" },
];

function BookCard({ book, number }: { book: ReadingListBook; number: number }) {
  const links = BUY_LINKS.flatMap((l) => {
    const url = book[l.field];
    return url ? [{ ...l, url }] : [];
  });
  return (
    <Card padding="md">
      <View className="flex-row items-start gap-3">
        {book.coverUrl ? (
          <Image
            source={{ uri: book.coverUrl }}
            accessibilityLabel={`Cover of ${book.title}`}
            resizeMode="cover"
            style={{ width: 72, height: 108, borderRadius: 6 }}
          />
        ) : (
          <View
            className="items-center justify-center rounded-md bg-accent-soft"
            style={{ width: 72, height: 108 }}
          >
            <Text className="text-base font-semibold text-accent">{number}</Text>
          </View>
        )}
        <View className="flex-1">
          <Text className="text-base font-semibold text-ink">{book.title}</Text>
          <Text className="mt-0.5 text-sm text-muted">{book.author}</Text>
          {book.why ? <Text className="mt-2 text-sm text-ink">{book.why}</Text> : null}
          {links.length > 0 ? (
            <View className="mt-2.5 flex-row flex-wrap gap-2">
              {links.map((l) => (
                <Pressable
                  key={l.field}
                  accessibilityRole="link"
                  accessibilityLabel={`Buy ${book.title}: ${l.label}`}
                  onPress={() => void Linking.openURL(l.url).catch(() => {})}
                  className="flex-row items-center gap-1.5 rounded-full border border-border px-2.5 py-1 active:bg-sunken web:hover:bg-sunken"
                >
                  <Icon name={l.icon} size={13} color={colors.accent} />
                  <Text className="text-xs font-semibold text-accent">{l.label}</Text>
                </Pressable>
              ))}
            </View>
          ) : null}
        </View>
      </View>
    </Card>
  );
}

function ReadingListEditor({
  initial,
  onDone,
}: {
  initial: ReadingListBook[];
  onDone: () => void;
}) {
  const save = useMutation(api.academyReadingList.save);
  const { run, toast, dismiss } = useActionRunner();
  const [books, setBooks] = useState<ReadingListBook[]>(initial);
  const [saving, setSaving] = useState(false);
  const problems = readingListProblems(books);

  const update = (i: number, patch: Partial<ReadingListBook>) =>
    setBooks((prev) => replaceAt(prev, i, { ...prev[i], ...patch }));

  const onSave = async () => {
    setSaving(true);
    const ok = await run(() => save({ books }).then(() => true), {
      errorTitle: "Couldn't save the reading list",
    });
    setSaving(false);
    if (ok) onDone();
  };

  return (
    <View>
      <SectionHeader title="Edit reading list" count={books.length} />
      <Text className="-mt-1 mb-2.5 text-sm text-muted">
        Saving changes the list for everyone.
      </Text>
      <View className="gap-3">
        {books.map((book, i) => (
          <Card key={i} padding="md">
            <View className="mb-2 flex-row items-center justify-between">
              <Text className="text-sm font-semibold text-muted">Book {i + 1}</Text>
              <MoveControls
                index={i}
                count={books.length}
                noun="book"
                onMove={(to) => setBooks((prev) => moveItem(prev, i, to))}
                onRemove={() => setBooks((prev) => removeAt(prev, i))}
              />
            </View>
            <TextField
              label="Title"
              value={book.title}
              onChangeText={(title) => update(i, { title })}
            />
            <TextField
              label="Author"
              value={book.author}
              onChangeText={(author) => update(i, { author })}
            />
            <TextField
              label="Why read it"
              hint="One or two sentences."
              multiline
              numberOfLines={2}
              value={book.why}
              onChangeText={(why) => update(i, { why })}
            />
            {LINK_INPUTS.map((l) => (
              <TextField
                key={l.field}
                label={l.label}
                placeholder="https://"
                autoCapitalize="none"
                keyboardType="url"
                value={book[l.field] ?? ""}
                onChangeText={(value) => update(i, { [l.field]: value })}
              />
            ))}
          </Card>
        ))}
        <Button
          title="Add a book"
          icon="plus"
          variant="secondary"
          onPress={() => setBooks((prev) => insertAt(prev, prev.length, { ...BLANK }))}
        />
      </View>
      {problems.length > 0 ? (
        <View className="mt-3 gap-1">
          {problems.map((p) => (
            <Text key={p} className="text-sm text-danger">
              {p}
            </Text>
          ))}
        </View>
      ) : null}
      <View className="mt-4 flex-row gap-2">
        <Button
          title="Save"
          icon="check"
          loading={saving}
          disabled={problems.length > 0 || saving}
          onPress={() => void onSave()}
        />
        <Button title="Cancel" variant="ghost" onPress={onDone} />
      </View>
      <ToastView toast={toast} onDismiss={dismiss} />
    </View>
  );
}
