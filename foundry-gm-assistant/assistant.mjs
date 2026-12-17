import { editableFields, proposalFor, patchFor } from "./changes.mjs";

const ID = "foundry-gm-assistant";
const TITLE = "Помощник ведущего";
const ICON = "fa-solid fa-wand-magic-sparkles";
const PANEL_ID = `${ID}-panel`;
const DEFAULT_ENDPOINT = "http://127.0.0.1:8787/foundry-assistant/v1/reply";
const SUPPORTED = new Set(["Actor", "Item", "Macro", "JournalEntry", "JournalEntryPage"]);
const { ApplicationV2, HandlebarsApplicationMixin } = foundry.applications.api;

function plainText(value, limit = 8_000) {
  if (typeof value !== "string") return "";
  const template = document.createElement("template");
  template.innerHTML = value;
  return template.content.textContent.trim().slice(0, limit);
}

function describeDocument(subject) {
  if (!subject) return null;
  const source = subject.toObject();
  let details = "";
  switch (subject.documentName) {
    case "Macro":
      details = source.command?.slice(0, 16_000) ?? "";
      break;
    case "JournalEntry":
      details = (source.pages ?? []).filter(page => page.type === "text").slice(0, 4)
        .map(page => `${page.name}\n${plainText(page.text?.content, 2_500)}`).join("\n\n").slice(0, 8_000);
      break;
    case "JournalEntryPage":
      details = plainText(source.text?.content);
      break;
    default:
      details = plainText(source.system?.description?.value ?? source.system?.description ?? source.system?.details?.biography?.value);
  }
  return {
    uuid: subject.uuid,
    type: subject.documentName,
    subtype: source.type ?? "",
    name: subject.name,
    locked: Boolean(subject.compendium?.locked ?? (subject.pack && game.packs.get(subject.pack)?.locked)),
    details,
    fields: editableFields(subject.documentName, source)
  };
}

function endpoint(value) {
  const url = new URL(value);
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.username || url.password || (url.protocol !== "https:" && !(loopback && url.protocol === "http:"))) {
    throw new Error("Укажи адрес HTTPS или локальный HTTP на 127.0.0.1.");
  }
  return url.href;
}

function sheetDocument(application) {
  return [application.document, application.actor, application.item, application.object]
    .find(candidate => SUPPORTED.has(candidate?.documentName));
}

class Assistant extends HandlebarsApplicationMixin(ApplicationV2) {
  static DEFAULT_OPTIONS = {
    id: PANEL_ID,
    classes: [ID],
    window: { title: TITLE, icon: ICON, resizable: true },
    position: { width: 580, height: 660 },
    actions: {
      send: Assistant.#send,
      applyProposal: Assistant.#applyProposal,
      discardProposal: Assistant.#discardProposal,
      trial: Assistant.#trial,
      saveConnection: Assistant.#saveConnection,
      checkConnection: Assistant.#checkConnection,
      clearSubject: Assistant.#clearSubject
    }
  };

  static PARTS = {
    main: { template: `modules/${ID}/panel.hbs` }
  };

  #uuid = null;
  #messages = [];
  #preview = null;
  #busy = false;
  #draft = "";
  #searchDocs = false;
  #status = "";

  async open(subject = null) {
    if (!this.#busy) {
      const uuid = subject?.uuid ?? null;
      if (uuid !== this.#uuid) {
        this.#messages = [];
        this.#preview = null;
        this.#status = "";
        this.#draft = "";
      }
      this.#uuid = uuid;
    }
    return this.render({ force: true });
  }

  async _prepareContext(options) {
    const context = await super._prepareContext(options);
    const subject = await this.#resolveSubject();
    const preview = this.#preview;
    return {
      ...context,
      subjectName: subject?.name,
      trialEnabled: subject?.documentName === "Item",
      messages: this.#messages,
      preview,
      changes: preview?.changes?.map(change => ({
        ...change,
        asNumber: typeof change.after === "number",
        asBoolean: typeof change.after === "boolean"
      })),
      previewTitle: preview?.code ? `Черновик макроса: ${preview.name}` : preview?.subject?.name,
      applyLabel: preview?.code ? "Сохранить макрос" : preview?.action === "copy_item" ? "Создать копию предмета" : "Применить правки",
      status: this.#status,
      busy: this.#busy,
      draft: this.#draft,
      searchDocs: this.#searchDocs,
      endpoint: game.settings.get(ID, "endpoint"),
      connectionReady: Boolean(game.settings.get(ID, "token"))
    };
  }

  async _onRender(context, options) {
    await super._onRender(context, options);
    const thread = this.element.querySelector("[data-thread]");
    if (thread) thread.scrollTop = thread.scrollHeight;
    const input = this.element.querySelector("[name=question]");
    if (input) input.oninput = () => { this.#draft = input.value; };
    const docs = this.element.querySelector("[name=searchDocs]");
    if (docs) docs.onchange = () => { this.#searchDocs = docs.checked; };
  }

  async #resolveSubject() {
    return this.#uuid ? await foundry.utils.fromUuid(this.#uuid) : null;
  }

  #message(role, text, sources = []) {
    this.#messages.push({ role, text, label: role === "user" ? "Ты" : "Помощник", sources });
    this.#messages = this.#messages.slice(-20);
  }

  async #request(payload) {
    const token = game.settings.get(ID, "token");
    if (!token) throw new Error("Укажи токен подключения в настройках панели.");
    const response = await fetch(endpoint(game.settings.get(ID, "endpoint")), {
      method: "POST",
      redirect: "error",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(110_000),
      body: JSON.stringify(payload)
    });
    if (!response.ok) {
      const error = await response.json().catch(() => ({}));
      throw new Error(error.error || `Сервис вернул HTTP ${response.status}.`);
    }
    return response.json();
  }

  static async #send() {
    if (!game.user.isGM || this.#busy) return;
    const question = this.#draft.trim();
    const token = game.settings.get(ID, "token");
    if (!question || !token) {
      this.#status = !token ? "Укажи токен подключения в настройках панели." : "Введи вопрос или задание.";
      return this.render();
    }

    this.#busy = true;
    this.#preview = null;
    this.#status = "";
    const history = this.#messages.slice(-8).map(({ role, text }) => ({ role, content: text.slice(0, 3_000) }));
    this.#draft = "";
    this.#message("user", question);
    try {
      await this.render();
      const selected = await this.#resolveSubject();
      if (this.#uuid && !selected) throw new Error("Карточка недоступна. Открой её снова из мира.");
      const subject = describeDocument(selected);
      const reply = await this.#request({
        question,
        history,
        searchDocs: this.#searchDocs,
        context: {
          foundry: game.version,
          system: { id: game.system.id, version: game.system.version },
          modules: Array.from(game.modules.values()).filter(module => module.active).slice(0, 100)
            .map(({ id, version }) => ({ id, version })),
          subject
        }
      });
      if (typeof reply.reply !== "string") throw new Error("Обработчик вернул ответ в неподдерживаемом формате.");
      const sources = Array.isArray(reply.sources)
        ? reply.sources.filter(source => typeof source?.title === "string" && typeof source.url === "string" && /^https?:\/\//i.test(source.url)).slice(0, 8)
        : [];
      this.#message("assistant", reply.reply, sources);
      this.#preview = proposalFor(reply.proposal, subject);
    } catch (error) {
      this.#status = error instanceof TypeError ? "Не удалось связаться с обработчиком. Проверь адрес подключения." : error.message;
      if (this.#messages.at(-1)?.role === "user") {
        this.#messages.pop();
        this.#draft = question;
      }
    } finally {
      this.#busy = false;
      await this.render();
    }
  }

  static async #trial() {
    if (!game.user.isGM || this.#busy) return;
    try {
      const subject = describeDocument(await this.#resolveSubject());
      if (subject?.type !== "Item") throw new Error("Открой карточку предмета из списка или компендиума.");
      const name = `${subject.name.slice(0, 130)} · пробная копия`;
      this.#preview = proposalFor({ action: "copy_item", changes: [{ path: "name", value: name }] }, subject);
      this.#status = "Пробный предпросмотр готов. Копия появится в списке предметов мира после сохранения.";
    } catch (error) {
      this.#status = error.message;
    }
    await this.render();
  }

  static async #applyProposal() {
    if (!game.user.isGM || this.#busy || !this.#preview) return;
    this.#busy = true;
    try {
      const current = this.#preview;
      let proposal;
      if (current.action === "draft_macro") {
        proposal = proposalFor({
          action: current.action,
          name: this.element.querySelector("[name=macroName]").value,
          code: this.element.querySelector("[name=macroCode]").value
        });
      } else {
        const inputs = this.element.querySelectorAll("[data-change-value]");
        proposal = proposalFor({
          action: current.action,
          changes: current.changes.map(({ path }, index) => {
            const input = inputs[index];
            const value = input.type === "checkbox" ? input.checked : input.type === "number" ? input.valueAsNumber : input.value;
            return { path, value };
          })
        }, current.subject);
      }
      this.#preview = proposal;
      await this.render();
      let saved;
      if (proposal.action === "draft_macro") {
        saved = await CONFIG.Macro.documentClass.create({
          name: proposal.name,
          type: "script",
          command: proposal.code
        });
      } else {
        const subject = await foundry.utils.fromUuid(proposal.subject.uuid);
        if (!subject) throw new Error("Карточка больше недоступна.");
        const patch = patchFor(subject.toObject(), proposal);
        if (proposal.action === "copy_item") {
          const source = subject.toObject();
          delete source._id;
          delete source._stats;
          if (subject.pack || subject.parent) source.folder = null;
          foundry.utils.mergeObject(source, foundry.utils.expandObject(patch));
          saved = await CONFIG.Item.documentClass.create(source);
        } else {
          if (!subject.canUserModify(game.user, "update")) throw new Error("Недостаточно прав для правки карточки.");
          saved = await subject.update(patch);
        }
      }
      if (!saved) throw new Error("Foundry не сохранил документ.");
      this.#preview = null;
      this.#status = `Сохранено в мире: ${saved.name}`;
    } catch (error) {
      this.#status = error.message;
    } finally {
      this.#busy = false;
      await this.render();
    }
  }

  static async #discardProposal() {
    if (this.#busy) return;
    this.#preview = null;
    this.#status = "";
    await this.render();
  }

  static async #clearSubject() {
    return this.open();
  }

  static async #saveConnection() {
    if (!game.user.isGM || this.#busy) return;
    const url = this.element.querySelector("[name=endpoint]").value.trim();
    const token = this.element.querySelector("[name=token]").value.trim();
    try {
      const validatedUrl = endpoint(url);
      if (validatedUrl !== game.settings.get(ID, "endpoint") && !token) {
        throw new Error("Для нового адреса введи токен заново.");
      }
      if (token) await game.settings.set(ID, "token", token);
      await game.settings.set(ID, "endpoint", validatedUrl);
      this.#status = "Настройки подключения сохранены в этом браузере.";
    } catch (error) {
      this.#status = error.message;
    }
    await this.render();
  }

  static async #checkConnection() {
    if (!game.user.isGM || this.#busy) return;
    this.#busy = true;
    this.#status = "";
    try {
      await this.render();
      const reply = await this.#request({ checkConnection: true });
      if (reply?.ok !== true) throw new Error("Обработчик вернул неожиданный ответ на проверку подключения.");
      this.#status = "Обработчик доступен, токен принят.";
    } catch (error) {
      this.#status = error instanceof TypeError ? "Не удалось связаться с обработчиком. Проверь адрес подключения." : error.message;
    } finally {
      this.#busy = false;
      await this.render();
    }
  }
}

let assistant;
function openAssistant(subject = null) {
  if (!game.user?.isGM) return;
  assistant = foundry.applications.instances?.get(PANEL_ID) ?? assistant ?? new Assistant();
  return assistant.open(subject);
}

function addSettingsButton(element) {
  const root = element?.[0] ?? element;
  if (!game.user?.isGM || !root?.querySelector || root.querySelector("[data-foundry-gm-assistant='open']")) return;

  const button = root.ownerDocument.createElement("button");
  button.type = "button";
  button.className = "foundry-gm-assistant-launch";
  button.dataset.foundryGmAssistant = "open";
  button.setAttribute("aria-haspopup", "dialog");
  const icon = root.ownerDocument.createElement("i");
  icon.className = ICON;
  icon.setAttribute("aria-hidden", "true");
  button.append(icon, ` ${TITLE}`);
  button.addEventListener("click", () => openAssistant());

  const configure = root.querySelector('button[data-action="configureSettings"], button[data-action="configure"]');
  if (configure) configure.after(button);
  else root.prepend(button);
}

Hooks.once("init", () => {
  game.settings.register(ID, "endpoint", { scope: "client", config: false, type: String, default: DEFAULT_ENDPOINT });
  game.settings.register(ID, "token", { scope: "client", config: false, type: String, default: "" });
  game.settings.registerMenu(ID, "openAssistant", {
    name: TITLE,
    label: "Открыть помощника",
    hint: "Чат, предпросмотр правок и черновики макросов.",
    icon: ICON,
    type: Assistant,
    restricted: true
  });
});

Hooks.on("renderSettings", (_application, element) => addSettingsButton(element));
Hooks.once("ready", () => addSettingsButton(globalThis.ui?.settings?.element));

Hooks.on("getSceneControlButtons", controls => {
  if (!game.user?.isGM || !controls.tokens?.tools) return;
  controls.tokens.tools[ID] = {
    name: ID, title: TITLE, icon: ICON, button: true,
    visible: true,
    order: Object.keys(controls.tokens.tools).length,
    onChange: () => openAssistant(globalThis.canvas?.tokens?.controlled?.[0]?.actor ?? null)
  };
});

Hooks.on("getHeaderControlsApplicationV2", (application, controls) => {
  if (!game.user?.isGM) return;
  const subject = sheetDocument(application);
  if (!subject || controls.some(control => control.action === ID)) return;
  controls.push({
    action: ID, label: TITLE, icon: ICON,
    onClick: () => openAssistant(subject)
  });
});

function addLegacySheetButton(application, buttons) {
  if (!game.user?.isGM) return;
  const subject = sheetDocument(application);
  if (!subject || buttons.some(button => button.class === ID)) return;
  buttons.unshift({
    class: ID, label: "Помощник", icon: ICON,
    onclick: () => openAssistant(subject)
  });
}

Hooks.on("getApplicationV1HeaderButtons", addLegacySheetButton);
Hooks.on("getApplicationHeaderButtons", addLegacySheetButton);
