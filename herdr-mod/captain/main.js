// Captain mission control panel for herdr-app (GPUI).
// Reads .pi/captains/index.json + snapshot.json for the focused space and exposes
// 1-click Keep / Park / Peek actions over live herdr.* crew terminals.

import { h_flex, v_flex } from "gpui-base";
import { div, View } from "gpui-kit";
import { checking, readTextFile, run, spaces, terminals, theme } from "herdr";

const STATUS_DOT = {
  blocked: "!",
  working: "*",
  done: "+",
  idle: ".",
  error: "x",
};

// Spend against caps, for example "tokens 1200/50000 | minutes 3/120 | dollars 0.00/off".
function formatSpend(mission) {
  const caps = mission.caps ?? {};
  const spend = mission.spend ?? {};
  const cap = (n, show = String) => (n === null || n === undefined ? "off" : show(n));
  const dollars = (cents) => ((cents ?? 0) / 100).toFixed(2);
  return [
    `tokens ${spend.tokens ?? 0}/${cap(caps.tokens)}`,
    `minutes ${Math.floor((spend.workerSeconds ?? 0) / 60)}/${cap(caps.minutes)}`,
    `dollars ${dollars(spend.dollarCents)}/${cap(caps.dollarCents, dollars)}`,
  ].join(" | ");
}

function activeSpaceFolder() {
  const list = spaces() ?? [];
  const active = list.find((s) => s.active) ?? list[0];
  return active?.folder ?? "";
}

function captainTerminals() {
  return (terminals() ?? []).filter(
    (t) => t?.labels?.["fabric.runner"] === "herdr" || Boolean(t?.labels?.["captain.template"]),
  );
}

export default class CaptainPanel extends View {
  init(_props, cx) {
    this.snapshot = null;
    this.missions = [];
    this.error = null;
    this.folder = "";

    if (!checking()) {
      void this.refresh(cx);
      cx.timer.every(3000, (cx) => {
        void this.refresh(cx);
      });
    }
  }

  async refresh(cx) {
    const folder = activeSpaceFolder();
    this.folder = folder;
    if (!folder) {
      this.missions = [];
      this.snapshot = null;
      cx.notify();
      return;
    }

    try {
      const indexRaw = await readTextFile(`${folder}/.pi/captains/index.json`);
      if (!indexRaw) {
        this.missions = [];
        this.snapshot = null;
        this.error = null;
        cx.notify();
        return;
      }
      const index = JSON.parse(indexRaw);
      const missions = Array.isArray(index?.missions) ? index.missions : [];
      this.missions = missions;
      const latest = missions[0];
      if (latest?.snapshotPath) {
        const snapRaw = await readTextFile(latest.snapshotPath);
        this.snapshot = snapRaw ? JSON.parse(snapRaw) : null;
      } else {
        this.snapshot = null;
      }
      this.error = null;
    } catch (err) {
      this.error = String(err);
    }
    cx.notify();
  }

  render() {
    const t = theme();
    const fg = t?.fg ?? "#e6e6e6";
    const muted = t?.muted ?? "#8a8f98";
    const border = t?.border ?? "#2a2e35";
    const accent = t?.accent ?? "#6ee7b7";
    const warn = "#f59e0b";

    const crew = captainTerminals();
    const snap = this.snapshot;
    const mission = snap?.mission;
    const slices = Array.isArray(snap?.slices) ? snap.slices : [];
    const openDecisions = (Array.isArray(snap?.decisions) ? snap.decisions : []).filter(
      (d) => d.status === "open",
    );

    const children = [];

    children.push(
      h_flex()
        .justify_between()
        .items_center()
        .pb(8)
        .border_b_1()
        .border_color(border)
        .children([
          div().text_sm().font_semibold().text_color(fg).child("Captain"),
          div()
            .text_xs()
            .text_color(muted)
            .child(mission ? mission.slug : `${crew.length} crew`),
        ]),
    );

    if (this.error) {
      children.push(div().text_xs().text_color(warn).pt(6).child(`Read error: ${this.error}`));
    }

    if (mission) {
      children.push(
        v_flex()
          .gap(2)
          .pt(8)
          .children([
            div().text_xs().text_color(fg).child(mission.goal),
            div().text_xs().text_color(muted).child(formatSpend(mission)),
          ]),
      );
    } else {
      children.push(
        div().text_xs().text_color(muted).pt(8).child("No active Captain mission in this space."),
      );
    }

    if (openDecisions.length > 0) {
      children.push(
        div()
          .text_xs()
          .font_semibold()
          .text_color(warn)
          .pt(10)
          .child(`Accept Cards (${openDecisions.length})`),
      );
      for (const d of openDecisions) {
        const actions = [];
        if (d.terminalAddress) {
          actions.push(
            div()
              .px(6)
              .py(2)
              .rounded(4)
              .border_1()
              .border_color(accent)
              .text_xs()
              .text_color(accent)
              .on_click(() => run("terminal.keep", { terminal: d.terminalAddress, place: "right" }))
              .child("Keep"),
          );
          actions.push(
            div()
              .px(6)
              .py(2)
              .rounded(4)
              .border_1()
              .border_color(border)
              .text_xs()
              .text_color(fg)
              .on_click(() => run("terminal.peek", { terminal: d.terminalAddress }))
              .child("Peek"),
          );
        }
        children.push(
          v_flex()
            .gap(4)
            .p(8)
            .mt(4)
            .rounded(6)
            .border_1()
            .border_color(border)
            .children([
              div()
                .text_xs()
                .font_semibold()
                .text_color(fg)
                .child(`${d.id ?? ""} ${d.title}`),
              div().text_xs().text_color(muted).child(d.summary),
              Array.isArray(d.options) && d.options.length > 0
                ? div()
                    .text_xs()
                    .text_color(muted)
                    .child(`Options: ${d.options.map((o) => o.id).join(", ")}`)
                : null,
              d.changesSummary ? div().text_xs().text_color(muted).child(d.changesSummary) : null,
              d.checksSummary ? div().text_xs().text_color(accent).child(d.checksSummary) : null,
              actions.length > 0 ? h_flex().gap(6).pt(2).children(actions) : null,
            ]),
        );
      }
    }

    if (slices.length > 0) {
      children.push(
        div().text_xs().font_semibold().text_color(muted).pt(10).child(`Slices (${slices.length})`),
      );
      for (const s of slices) {
        children.push(
          h_flex()
            .justify_between()
            .items_center()
            .py(3)
            .children([
              div().text_xs().text_color(fg).child(`${s.id} · ${s.title}`),
              div().text_xs().text_color(muted).child(`${s.status} (${s.seatRunner})`),
            ]),
        );
      }
    }

    children.push(
      div().text_xs().font_semibold().text_color(muted).pt(10).child(`Herdr Crew (${crew.length})`),
    );
    if (crew.length === 0) {
      children.push(div().text_xs().text_color(muted).pt(2).child("No active herdr.* crew terminals."));
    } else {
      for (const term of crew) {
        const mark = STATUS_DOT[term.status] ?? ".";
        const label = term.labels?.["captain.template"] ?? term.name ?? term.address;
        children.push(
          h_flex()
            .justify_between()
            .items_center()
            .py(4)
            .children([
              div().text_xs().text_color(fg).child(`[${mark}] ${label} (${term.address})`),
              h_flex()
                .gap(4)
                .children([
                  div()
                    .px(5)
                    .py(1)
                    .rounded(4)
                    .border_1()
                    .border_color(accent)
                    .text_xs()
                    .text_color(accent)
                    .on_click(() => run("terminal.keep", { terminal: term.address, place: "right" }))
                    .child("Keep"),
                  div()
                    .px(5)
                    .py(1)
                    .rounded(4)
                    .border_1()
                    .border_color(border)
                    .text_xs()
                    .text_color(muted)
                    .on_click(() => run("terminal.park", { terminal: term.address }))
                    .child("Park"),
                ]),
            ]),
        );
      }
    }

    return v_flex().size_full().p(10).gap(2).children(children);
  }
}
