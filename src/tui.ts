import { Plugin } from "@opencode/plugin/tui";
import { BoxRenderable, ScrollBoxRenderable, TextRenderable } from "@opentui/core";
import { createEffect, createMemo } from "solid-js";

export default Plugin.define({
  id: "agentic-kit.workflow.v0.9.tui",
  setup(ctx) {
    return ctx.ui.slot({
      append: "session.composer.top",
      render({ sessionID }) {
        const output = createMemo(() => {
          const notices = new Map<string, string>();
          for (const message of ctx.data.session.message.list(sessionID)) {
            if (message.type === "synthetic" && message.metadata?.agenticKitTaskResult === true)
              notices.set(message.id, message.description ?? message.text);
          }
          for (const item of ctx.data.session.pending.list(sessionID)) {
            if (item.type === "synthetic" && item.payload.metadata?.agenticKitTaskResult === true)
              notices.set(item.id, item.payload.description ?? item.payload.text);
          }
          return [...notices.values()].join("\n\n");
        });
        const box = new BoxRenderable(ctx.renderer, { flexDirection: "column", paddingLeft: 2, paddingRight: 2 });
        const heading = new TextRenderable(ctx.renderer, { content: "Agentic Kit", fg: ctx.theme.text.muted });
        const scroll = new ScrollBoxRenderable(ctx.renderer, {
          maxHeight: 10,
          stickyScroll: true,
          stickyStart: "bottom",
        });
        const text = new TextRenderable(ctx.renderer, { wrapMode: "word", selectable: true });
        createEffect(() => {
          const content = output();
          box.visible = content.length > 0;
          text.content = content;
          heading.fg = ctx.theme.text.muted;
        });
        scroll.add(text);
        box.add(heading);
        box.add(scroll);
        return box;
      },
    });
  },
});
