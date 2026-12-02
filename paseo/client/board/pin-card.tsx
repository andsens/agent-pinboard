import { openExternalUrl, useRpc } from "@getpaseo/plugin/client";
import { Icon, Markdown, TextInput, copyText } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { type ReactNode, useRef, useState } from "react";
import {
  Image,
  type LayoutChangeEvent,
  type NativeSyntheticEvent,
  Pressable,
  Text,
  type TextInput as NativeTextInput,
  type TextInputKeyPressEventData,
  View,
} from "react-native";
import {
  BADGES,
  OUTPUT_CAP,
  TEXT_CAP,
  ago,
  badgeOf,
  canSend,
  isBehind,
  isMulti,
  leadIn,
  picked,
  queuedLine,
  tickDraft,
} from "../../shared/board/logic";
import {
  type ActionIcon,
  PRIMARY,
  fieldPlaceholder,
  iconRow,
  multiHint,
  optionTitle,
  outputPlaceholder,
  pressAction,
  showField,
} from "../../shared/board/pin-ui";
import type { Action, Attachment, Draft, Link, Pin, Wording } from "../../shared/board/types";
import { attachmentRpc } from "../../shared/contracts";
import { type ThemeMode, boardUrl } from "../protocol";
import { PinFrameView, canEmbed } from "../web";
import { type Palette, kindColor } from "./colors";
import type { BoardActions } from "./use-board";

/** What a pin needs from the board around it. */
export interface PinEnv {
  p: Palette;
  mode: ThemeMode;
  /** Paseo on desktop or in a browser: Enter sends from a field, and a free-form pin can get its frame. */
  web: boolean;
  /** The base URL of the core, for the frame of a free-form pin. */
  base: string | null;
  /** Whether the core answers at `base` from this client, so a frame can load. */
  frameable: boolean;
  board: string;
  actions: BoardActions;
  openLink(link: Link): void;
  /** Shows an agent in Paseo; undefined where the client can't. */
  openAgent?: (agentId: string) => void;
}

const MONO = { fontFamily: "monospace" } as const;
const BASE = 14;

/** The glyph of an action icon: a Lucide icon, or the rephrase bubble of the view (web/src/icons.ts). */
function ActionGlyph({ icon, size, color }: { icon: ActionIcon | "copy" | "sent"; size: number; color: string }) {
  if (icon === "rephrase") {
    // A speech bubble whose outline turns into a circular arrow: say it again (the user, 2026-12-02). Drawn with the
    // colour in the markup, so it doesn't depend on how a host fills currentColor.
    const svg =
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="${color}" stroke-width="2" ` +
      `stroke-linecap="round" stroke-linejoin="round"><path d="M19.2 6.8L17.39 4.99C15.94 3.6 14.02 2.8 12 2.8A7.2 ` +
      `7.2 0 0 0 5.6 13.28L4 18l4.72-1.6A7.2 7.2 0 0 0 19.2 10"/><path d="M19.2 2.8v4h-4"/></svg>`;
    return <Icon icon={{ svg }} size={size} color={color} />;
  }
  const name = { check: "Check", x: "X", reply: "Reply", undo: "Undo2", copy: "Copy", sent: "CheckCheck" }[icon];
  return <Icon name={name} size={size} color={color} />;
}

function IconButton({
  icon,
  label,
  onPress,
  disabled,
  color,
  activeColor,
}: {
  icon: ActionIcon | "copy";
  label: string;
  onPress(): void;
  disabled?: boolean;
  color: string;
  /** The colour while pressed, which tells what the action does (the view: on hover). */
  activeColor: string;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled: !!disabled }}
      disabled={disabled}
      onPress={onPress}
      hitSlop={6}
      style={{ width: 26, height: 26, alignItems: "center", justifyContent: "center", opacity: disabled ? 0.45 : 1 }}
    >
      {({ pressed }) => <ActionGlyph icon={icon} size={18} color={pressed ? activeColor : color} />}
    </Pressable>
  );
}

/** The colour an action icon takes while pressed (web/static/style.css: on hover). */
function actionColor(pin: Pin, action: Action | "note" | "take-back", p: Palette): string {
  if (action === "take-back") return p.queued;
  if (action === "approve" || action === "done") return p.queued;
  if (action === "answer") return pin.kind === "task" || pin.kind === "approval" ? p.accent : p.queued;
  if (action === "reject" || action === "dismiss" || action === "acknowledge") return p.critical;
  if (action === "rephrase") return p.changed;
  return p.accent;
}

/** A text field of one line that grows with its text, up to about 14 lines. */
function Field({
  value,
  placeholder,
  cap,
  readOnly,
  mono,
  env,
  inputRef,
  onChange,
  onEnter,
  onEscape,
}: {
  value: string;
  placeholder: string;
  cap: number;
  readOnly: boolean;
  mono?: boolean;
  env: PinEnv;
  inputRef?: React.Ref<NativeTextInput>;
  onChange(text: string): void;
  onEnter?: () => void;
  onEscape?: () => void;
}) {
  const { p } = env;
  const [height, setHeight] = useState(0);
  const line = BASE * 1.4;
  const onKeyPress = (e: NativeSyntheticEvent<TextInputKeyPressEventData>) => {
    // The same keys in every field, as in the chat box: Enter sends, Shift+Enter a new line (the user, 2026-12-02).
    // Only where there is a keyboard with Shift: on a phone, Enter is a new line and the icons send.
    if (!env.web) return;
    const ev = e.nativeEvent as TextInputKeyPressEventData & { shiftKey?: boolean; isComposing?: boolean };
    if (ev.key === "Enter" && !ev.shiftKey && !ev.isComposing && onEnter) {
      e.preventDefault();
      onEnter();
    } else if (ev.key === "Escape" && onEscape) onEscape();
  };
  return (
    <TextInput
      ref={inputRef}
      value={value}
      placeholder={placeholder}
      placeholderTextColor={p.muted}
      accessibilityLabel={placeholder}
      maxLength={cap}
      editable={!readOnly}
      multiline
      onChangeText={onChange}
      onKeyPress={onKeyPress}
      onContentSizeChange={(e) => setHeight(e.nativeEvent.contentSize.height)}
      style={{
        marginTop: 4,
        paddingVertical: 3,
        paddingHorizontal: 8,
        minHeight: line + 6,
        height: Math.min(line * 14, Math.max(line + 6, height)),
        color: readOnly ? p.muted : p.text,
        fontSize: mono ? BASE - 1 : BASE,
        ...(mono ? MONO : {}),
        borderColor: p.border,
        ...(mono
          ? { borderWidth: 1, borderRadius: 5 }
          : { borderBottomWidth: 1, borderStyle: readOnly ? "dotted" : value ? "solid" : "dashed" }),
      }}
    />
  );
}

/** Small markers before the summary: the badge the agent set, reworded, behind. */
function markers(pin: Pin, d: Draft | undefined, p: Palette): ReactNode[] {
  const out: ReactNode[] = [];
  const small = { fontSize: BASE - 4, fontWeight: "600" as const };
  const badge = badgeOf(pin);
  if (badge) {
    const look =
      badge === "blocker"
        ? { backgroundColor: p.critical, color: p.surface }
        : badge === "later"
          ? { color: p.accent }
          : { color: p.muted };
    out.push(
      <Text key="badge" accessibilityLabel={BADGES[badge].title} style={[small, look]}>
        {` ${BADGES[badge].label.toUpperCase()} `}
      </Text>,
    );
  }
  if (pin.changed) {
    out.push(
      <Text key="changed" accessibilityLabel={`Reworded at revision ${pin.revision}`} style={[small, { backgroundColor: p.changed, color: "#000" }]}>
        {" reworded "}
      </Text>,
    );
  }
  if (isBehind(d, pin) || isBehind(pin.answer, pin)) {
    const r = (pin.answer ?? d)!.revision;
    out.push(
      <Text key="behind" accessibilityLabel={`Written against revision ${r}; the pin is at ${pin.revision} now`} style={[small, { color: p.changed }]}>
        {` from r${r} `}
      </Text>,
    );
  }
  return out.flatMap((m, i) => [m, <Text key={`s${i}`}> </Text>]);
}

function WordingView({ w, p }: { w: Wording; p: Palette }) {
  return (
    <View>
      {w.summary ? <Text style={{ color: p.muted, textDecorationLine: "line-through" }}>{w.summary}</Text> : null}
      {w.detail ? <Markdown>{w.detail}</Markdown> : null}
      {(w.options ?? []).map((o) => (
        <Text key={o.id} style={{ color: p.text }}>
          {`• ${o.label}${o.description ? ` · ${o.description}` : ""}`}
        </Text>
      ))}
      {w.command ? <Text style={[MONO, { color: p.text, backgroundColor: p.code, padding: 6 }]}>{w.command}</Text> : null}
    </View>
  );
}

function AttachmentImage({ env, pin, n, name }: { env: PinEnv; pin: Pin; n: number; name: string }) {
  const call = useRpc(attachmentRpc);
  const [broken, setBroken] = useState(false);
  const image = useQuery({
    queryKey: ["agent-pinboard", "attachment", env.board, pin.id, pin.revision, n],
    queryFn: () => call({ board: env.board, pin: pin.id, n }),
    staleTime: Infinity,
  });
  if (image.isError) return <OpenInBrowser env={env} text={`The image ${name} can't show here.`} />;
  if (!image.data) return <Text style={{ color: env.p.muted }}>Loading…</Text>;
  if (broken) return <OpenInBrowser env={env} text={`The image ${name} can't show here.`} />;
  return (
    <Image
      accessibilityLabel={name}
      onError={() => setBroken(true)}
      source={{ uri: `data:${image.data.type};base64,${image.data.data}` }}
      resizeMode="contain"
      style={{ width: "100%", height: 260, borderRadius: 5, borderWidth: 1, borderColor: env.p.border }}
    />
  );
}

function AttachmentView({ env, pin, a, n }: { env: PinEnv; pin: Pin; a: Attachment; n: number }) {
  const { p } = env;
  if (a.type === "image") return <AttachmentImage env={env} pin={pin} n={n} name={a.name} />;
  const lines = (a.content ?? "").split("\n");
  return (
    <View style={{ backgroundColor: p.code, borderRadius: 5, paddingVertical: 6, paddingHorizontal: 8 }}>
      {a.type === "diff" ? (
        lines.map((line, i) => {
          const add = line.startsWith("+") && !line.startsWith("+++");
          const del = line.startsWith("-") && !line.startsWith("---");
          return (
            <Text
              key={i}
              style={[
                MONO,
                { fontSize: BASE - 1, color: line.startsWith("@@") ? p.muted : p.text },
                add ? { backgroundColor: p.add } : del ? { backgroundColor: p.del } : null,
              ]}
            >
              {line || " "}
            </Text>
          );
        })
      ) : (
        <Text style={[MONO, { fontSize: BASE - 1, color: p.text }]}>{a.content ?? ""}</Text>
      )}
    </View>
  );
}

/** One fold toggle of the small row under the summary. */
function Chip({ label, open, onPress, p, last }: { label: string; open: boolean; onPress(): void; p: Palette; last: boolean }) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ expanded: open }}
      onPress={onPress}
      // The last toggle takes the rest of its line, so the whole line opens it.
      style={last ? { flexGrow: 1 } : undefined}
    >
      <Text style={{ color: open ? p.text : p.muted, fontSize: BASE - 1.5 }}>{`${open ? "▾" : "▸"} ${label}`}</Text>
    </Pressable>
  );
}

/** A link of a pin: opened where Paseo can, else its target copied. */
function LinkChip({ link, env }: { link: Link; env: PinEnv }) {
  return (
    <Pressable accessibilityRole="link" accessibilityLabel={`${link.kind}: ${link.target}`} onPress={() => env.openLink(link)}>
      <Text style={{ color: env.p.accent, textDecorationLine: "underline", fontSize: BASE - 1.5 }}>{link.label || link.target}</Text>
    </Pressable>
  );
}

/**
 * One pin, compact (contract section 7): the summary with its age and icon actions on one line, the folded extras
 * in a small row below, then options or a text field where the kind takes one. A ghost (a pin that left the board)
 * stays in place, faded and inert, until the board drops it.
 */
export function PinCard({
  pin,
  ghost,
  env,
  onLayout,
}: {
  pin: Pin;
  ghost: boolean;
  env: PinEnv;
  onLayout?: (e: LayoutChangeEvent) => void;
}) {
  const { p, actions } = env;
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const textRef = useRef<NativeTextInput>(null);
  const flag = (f: string) => open.has(f);
  const toggle = (f: string, on?: boolean) =>
    setOpen((s) => {
      const next = new Set(s);
      if (on ?? !next.has(f)) next.add(f);
      else next.delete(f);
      return next;
    });
  const focusText = () => setTimeout(() => textRef.current?.focus(), 0);
  const openField = () => {
    toggle("note", true);
    focusText();
  };

  const d = actions.draft(pin);
  const queued = !!pin.answer;
  const status = pin.kind === "status";
  const edge = pin.changed ? p.changed : kindColor(pin.kind, p);
  const row = iconRow(pin, d, flag("note"), env.web ? " · Enter" : "");

  const press = (action: Action) => {
    const what = pressAction(pin, action, actions.draft(pin));
    if (what === "open-field") openField();
    else if (what === "send") actions.send(pin, action);
  };
  const enter = () => {
    const primary = PRIMARY[pin.kind];
    if (primary && !canSend(pin, primary, actions.draft(pin))) actions.send(pin, primary);
  };

  // The summary line.
  const lead = leadIn(pin.summary);
  const summary = (
    <Text style={{ flex: 1, color: p.text, fontSize: status ? BASE - 0.5 : BASE, lineHeight: BASE * 1.4 }}>
      {markers(pin, d, p)}
      {lead ? (
        <>
          <Text style={{ fontWeight: "700" }}>{lead[0]}</Text> {lead[1]}
        </>
      ) : (
        pin.summary
      )}
      <Text style={{ color: p.muted, fontSize: BASE - 2 }}>{`  ${ago(pin.updatedAt)}`}</Text>
    </Text>
  );

  const icons = (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 4, marginTop: -3, marginRight: -4 }}>
      {row.map((e) => {
        if (e.kind === "queued") {
          return (
            <Text
              key="queued"
              accessibilityLabel={e.title}
              style={{ fontSize: BASE - 2.5, fontWeight: "600", color: p.surface, backgroundColor: p.queued, paddingHorizontal: 4, borderRadius: 3 }}
            >
              {e.label}
            </Text>
          );
        }
        if (e.kind === "take-back") {
          return <IconButton key="take-back" icon={e.icon} label={e.label} onPress={() => actions.takeBack(pin)} color={p.queued} activeColor={p.queued} />;
        }
        if (e.kind === "note") {
          return (
            <IconButton
              key="note"
              icon={e.icon}
              label={e.label}
              onPress={() => {
                if (e.pressed && d?.text?.trim()) return focusText();
                toggle("note", !e.pressed);
                if (!e.pressed) focusText();
              }}
              color={e.pressed ? p.accent : p.muted}
              activeColor={p.accent}
            />
          );
        }
        return (
          <IconButton
            key={e.action}
            icon={e.icon}
            label={e.label}
            disabled={e.disabled}
            onPress={() => press(e.action)}
            color={p.muted}
            activeColor={actionColor(pin, e.action, p)}
          />
        );
      })}
    </View>
  );

  // The small row of folded extras.
  const more: ReactNode[] = [];
  if (pin.kind === "question" && pin.source) {
    const src = pin.source;
    const who = src.name || src.agent.slice(0, 8);
    const openAgent = env.openAgent;
    more.push(
      <Text key="source" style={{ color: p.muted, fontSize: BASE - 1.5 }}>
        {"via "}
        {openAgent ? (
          <Text accessibilityRole="link" onPress={() => openAgent(src.agent)} style={{ color: p.accent, textDecorationLine: "underline" }}>
            {who}
          </Text>
        ) : (
          who
        )}
      </Text>,
    );
    if (src.transcript) more.push(<LinkChip key="transcript" link={{ kind: "transcript", target: src.transcript, label: "transcript" }} env={env} />);
  }
  (pin.links ?? []).forEach((l, i) => more.push(<LinkChip key={`link${i}`} link={l} env={env} />));
  const chips: { f: string; label: string }[] = [];
  if (pin.detail) chips.push({ f: "detail", label: "details" });
  if (pin.previous && (pin.changed || isBehind(d, pin) || isBehind(pin.answer, pin))) chips.push({ f: "earlier", label: `earlier wording (r${pin.previous.revision})` });
  (pin.attachments ?? []).forEach((a, n) => chips.push({ f: `att${n}`, label: a.name }));
  chips.forEach((c, i) => more.push(<Chip key={c.f} label={c.label} open={flag(c.f)} onPress={() => toggle(c.f)} p={p} last={i === chips.length - 1} />));

  // Options of a decision or question.
  let options: ReactNode = null;
  if (pin.options?.length && (pin.kind === "decision" || pin.kind === "question")) {
    const multi = isMulti(pin);
    const ticked = picked(d);
    const queuedIds = picked(pin.answer);
    const full = multi && !!pin.maxChoices && ticked.length >= pin.maxChoices;
    options = (
      <View accessibilityRole={multi ? undefined : "radiogroup"} style={{ gap: 3, marginTop: 5 }}>
        {pin.options.map((o) => {
          // Single choice: a press is the whole answer and queues at once, with any typed text; a press on the queued
          // option takes it back. Several: a tick saves the ticked set as the draft and queues nothing.
          const on = multi ? ticked.includes(o.id) : queuedIds.includes(o.id);
          const drafted = !multi && !pin.answer && ticked.includes(o.id);
          const blocked = full && !on;
          const isQueued = multi ? on && queued : on;
          const title = multi
            ? blocked
              ? `At most ${pin.maxChoices} options`
              : on
                ? queued
                  ? "Queued; untick to change the answer"
                  : "Untick"
                : "Tick"
            : optionTitle(pin, d, on);
          const onPress = () => {
            if (multi) {
              const next = tickDraft(pin, d, o.id);
              if (!next) return;
              if (pin.answer) return actions.redraft(pin, next);
              return actions.editDraft(pin, { choices: next.choices });
            }
            if (on) return actions.takeBack(pin);
            const base: Draft = pin.answer ? { ...pin.answer, revision: pin.revision } : { ...(d ?? {}), revision: d?.revision ?? pin.revision };
            actions.send(pin, "answer", { ...base, choice: o.id });
          };
          const borderColor = isQueued ? p.queued : on || drafted ? p.accent : p.border;
          return (
            <Pressable
              key={o.id}
              accessibilityRole={multi ? "checkbox" : "button"}
              accessibilityState={multi ? { checked: on, disabled: blocked } : { selected: on }}
              accessibilityLabel={`${o.label}${o.description ? `, ${o.description}` : ""}. ${title}`}
              disabled={blocked}
              onPress={onPress}
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 6,
                paddingVertical: 3,
                paddingHorizontal: 8,
                borderRadius: 5,
                borderWidth: 1,
                borderStyle: drafted ? "dashed" : "solid",
                borderColor,
                backgroundColor: isQueued ? p.add : p.bg,
                opacity: blocked ? 0.5 : 1,
              }}
            >
              {multi ? (
                <View
                  style={{
                    width: 14,
                    height: 14,
                    borderRadius: 3,
                    borderWidth: 1,
                    borderColor: on ? (isQueued ? p.queued : p.accent) : p.muted,
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  {on ? <ActionGlyph icon="check" size={11} color={isQueued ? p.queued : p.accent} /> : null}
                </View>
              ) : on ? (
                <ActionGlyph icon="check" size={13} color={p.queued} />
              ) : null}
              <Text style={{ flexShrink: 1, color: p.text, fontSize: BASE }}>
                <Text style={{ fontWeight: "500" }}>{o.label}</Text>
                {o.description ? <Text style={{ color: p.muted, fontSize: BASE - 1 }}>{` · ${o.description}`}</Text> : null}
              </Text>
            </Pressable>
          );
        })}
        {multi ? <Text style={{ color: p.muted, fontSize: BASE - 2, paddingLeft: 2 }}>{multiHint(pin)}</Text> : null}
      </View>
    );
  }

  // A queued pin keeps the fields it had, read-only with what was sent, so its height doesn't change (the user,
  // 2026-12-02).
  const f: Draft | undefined = queued ? { revision: pin.answer!.revision, text: pin.answer!.text, output: pin.answer!.output } : d;
  let body: ReactNode = null;
  if (pin.kind === "html") {
    body = queued ? <QueuedLine pin={pin} p={p} /> : <FreeForm pin={pin} env={env} />;
  } else {
    body = (
      <>
        {pin.kind === "task" && pin.paste ? (
          <>
            <Field
              value={f?.output ?? ""}
              placeholder={outputPlaceholder(pin)}
              cap={OUTPUT_CAP}
              readOnly={queued}
              mono
              env={env}
              onChange={(output) => actions.editDraft(pin, { output })}
              onEnter={enter}
            />
            {pin.warning && f?.output ? <Text style={{ color: p.changed, fontSize: BASE - 1, marginTop: 4 }}>{pin.warning}</Text> : null}
          </>
        ) : null}
        {showField(pin, f, flag("note")) ? (
          <Field
            value={f?.text ?? ""}
            placeholder={fieldPlaceholder(pin)}
            cap={TEXT_CAP}
            readOnly={queued}
            env={env}
            inputRef={textRef}
            onChange={(text) => actions.editDraft(pin, { text })}
            onEnter={enter}
            onEscape={() => {
              if (!d?.text && flag("note")) toggle("note", false);
            }}
          />
        ) : null}
      </>
    );
  }

  return (
    <View
      onLayout={onLayout}
      pointerEvents={ghost ? "none" : "auto"}
      accessibilityElementsHidden={ghost}
      importantForAccessibility={ghost ? "no-hide-descendants" : "auto"}
      style={
        status
          ? { borderLeftWidth: 2, borderLeftColor: edge, paddingVertical: 2, paddingLeft: 8, paddingRight: 4 }
          : {
              backgroundColor: pin.changed ? p.changedBg : pin.kind === "critical" ? p.criticalBg : p.surface,
              borderWidth: 1,
              borderColor: pin.changed ? p.changed : p.border,
              borderLeftWidth: 3,
              borderLeftColor: edge,
              borderRadius: 6,
              paddingVertical: 6,
              paddingHorizontal: 10,
              opacity: queued && !ghost ? 0.7 : 1,
            }
      }
    >
      <View style={{ opacity: ghost ? 0.35 : 1 }}>
        <View style={{ flexDirection: "row", gap: 6, alignItems: "flex-start" }}>
          {summary}
          {icons}
        </View>
        {more.length ? <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", columnGap: 10, marginTop: 1 }}>{more}</View> : null}
        {flag("detail") && pin.detail ? (
          <View style={{ marginTop: 3 }}>
            <Markdown>{pin.detail}</Markdown>
          </View>
        ) : null}
        {flag("earlier") && pin.previous ? (
          <View style={{ marginTop: 3, borderLeftWidth: 2, borderLeftColor: p.changed, paddingLeft: 8 }}>
            <WordingView w={pin.previous} p={p} />
          </View>
        ) : null}
        {(pin.attachments ?? []).map((a, n) =>
          flag(`att${n}`) ? (
            <View key={`att${n}`} style={{ marginTop: 3 }}>
              <AttachmentView env={env} pin={pin} a={a} n={n} />
            </View>
          ) : null,
        )}
        {pin.rephrase ? (
          <Text style={{ color: p.changed, fontSize: BASE - 1, marginTop: 4 }}>
            {`Rephrase asked${pin.rephrase.note ? `: “${pin.rephrase.note}”` : ""}. Waiting for the new wording.`}
          </Text>
        ) : null}
        {pin.kind === "task" && pin.command ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 4, marginTop: 4 }}>
            <Text selectable style={[MONO, { flex: 1, color: p.text, fontSize: BASE - 1, backgroundColor: p.code, borderRadius: 5, paddingVertical: 3, paddingHorizontal: 8 }]}>
              {pin.command}
            </Text>
            <IconButton
              icon="copy"
              label="Copy the command"
              onPress={() => copyText(pin.command ?? "").catch(env.actions.fail)}
              color={p.muted}
              activeColor={p.text}
            />
          </View>
        ) : null}
        {options}
        {body}
      </View>
      {ghost ? (
        <View
          accessibilityLabel="Out of the queue"
          style={{ position: "absolute", top: 0, bottom: 0, left: 0, right: 0, alignItems: "center", justifyContent: "center" }}
        >
          <ActionGlyph icon="sent" size={22} color={p.queued} />
        </View>
      ) : null}
    </View>
  );
}

/** What is queued on a free-form pin, in one line. */
function QueuedLine({ pin, p }: { pin: Pin; p: Palette }) {
  return (
    <Text style={{ marginTop: 4, color: p.text, fontSize: BASE - 1 }}>
      <Text style={{ fontWeight: "600", color: p.surface, backgroundColor: p.queued }}>{" Queued "}</Text>
      {` ${queuedLine(pin, pin.answer!)}`}
    </Text>
  );
}

/**
 * Where a pin part can't show here: a short line on why, and Open in browser, which opens the board in the view of
 * the core. That URL works only on the machine that runs the core, and the line says so where this client can't
 * reach it.
 */
function OpenInBrowser({ env, text }: { env: PinEnv; text: string }) {
  const { p } = env;
  const url = env.base ? boardUrl(env.base, env.board, env.mode) : null;
  const where = env.frameable ? "" : ` The board opens only in a browser on the machine that runs the core${env.base ? ` (${env.base})` : ""}.`;
  return (
    <View style={{ marginTop: 4, gap: 4, alignItems: "flex-start" }}>
      <Text style={{ color: p.muted, fontSize: BASE - 1 }}>{text + where}</Text>
      {url ? (
        <Pressable
          accessibilityRole="link"
          accessibilityLabel={`Open in browser: ${url}`}
          onPress={() => openExternalUrl(url).catch(env.actions.fail)}
          style={{ borderWidth: 1, borderColor: p.border, borderRadius: 6, paddingVertical: 3, paddingHorizontal: 10, backgroundColor: p.bg }}
        >
          <Text style={{ color: p.text, fontSize: BASE - 1 }}>Open in browser</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

/**
 * The agent HTML of a free-form pin: in a frame of the view (pin.html of the core) where this client can load one,
 * else a short line and Open in browser. The check icon sends the value the frame saved last.
 */
function FreeForm({ pin, env }: { pin: Pin; env: PinEnv }) {
  if (canEmbed && env.frameable && env.base) {
    return <PinFrameView base={env.base} board={env.board} pin={pin.id} theme={env.mode} />;
  }
  const saved = pin.draft?.value !== undefined;
  return <OpenInBrowser env={env} text={`This pin holds HTML controls, which can't show here.${saved ? " The check sends the value saved in the browser." : ""}`} />;
}
