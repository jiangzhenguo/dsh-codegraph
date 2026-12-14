// dsh-codegraph client half — 渲染在「插件 → dsh-codegraph」详情页配置区的字段表单。
//
// 手写 __ModuleLoader__ factory bundle（CJS factory），与 dsh-token-usage 同构。
//
// 设置架构（dsh 0.1.7-alpha.1 / commit 601d6761e4 起）：
//   * 宿主半把 Config 字段标记 .volatile()，平台据此把该插件条目投影成一份
//     settings 表单，namespace = profile 里的条目 id（此处 'dsh-codegraph'，
//     见 ~/.dsh/profiles/web/cordis.patch.yml 与 package.json）。
//   * 旧的 ctx.settings.installSection、settingsScope 客户端服务、以及
//     settings.plugin.item 槽位均已移除。
//   * 客户端改用 ctx.configForms.get(ns) 取这份表单：ConfigForm 的
//     getSnapshot / subscribe / set / unset / mutate 与旧的 scope 同名同义。
//   * 注册进 plugins.bundle.config（key = 包的 npm 名 'dsh-codegraph'）；插件
//     管理器在该包详情页的描述与 rows 之间渲染它，view 恒为 'page'。页面自身
//     已给出标题与描述，故本表单只渲染字段与页脚，不再画卡片外框。
//
// 字段（对应 lib/index.js 的 Config）：
//   guideSearch  boolean  默认 true    优先指引（系统提示词注入）
//   frontload    boolean  默认 false   结构化 prompt 自动前置注入 <codegraph_context>
//   surface      'core' | 'full'  默认 'core'  工具面：4 个核心工具 / 全部 13 个
//
// 保存走 form.mutate(ops, revision)：整批编辑一次原子写、带 revision 围栏。
// 写入被宿主接受后，新 view 折回 mirror 并广播 settings/document-updated，
// 宿主半的 loader/volatile-update 重挂 prompt 段 / 工具面 / frontload 监听器，
// 无需重启。
window.__ModuleLoader__.load({
	id: "dsh-codegraph",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;

		var React = require("react");
		var createElement = React.createElement;

		var NS = "dsh-codegraph";

		var CSS = [
			".cg-card-field{flex-direction:column;gap:6px;padding:12px 0;display:flex}",
			".cg-card-field+.cg-card-field{border-top:1px solid var(--dsw-alias-border-l2)}",
			// 表单渲染在插件详情页已有的 .detailSection 内（该区段自带间距），
			// 因此不再画卡片外框 / 折叠头 / chevron——那些是旧 settings.plugin.item
			// 列表卡片的 chrome，新架构下由插件管理器页面自己提供。
			".cg-card-head{align-items:center;gap:8px;display:flex}",
			".cg-card-label{min-width:0;color:var(--dsw-alias-label-primary);flex:1;font-size:13px;font-weight:500;line-height:1.5}",
			".cg-card-hint{color:var(--dsw-alias-label-tertiary);margin:0;font-size:12px;line-height:1.5}",
			".cg-card-badges{align-items:center;gap:8px;display:inline-flex}",
			".cg-card-badge{white-space:nowrap;background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-secondary);border-radius:999px;padding:1px 8px;font-size:11px;font-weight:500;line-height:17px}",
			".cg-card-reset{font:inherit;color:var(--dsw-alias-label-secondary);cursor:pointer;background:0 0;border:none;padding:0;font-size:12px}",
			".cg-card-reset:hover:not(:disabled){color:var(--dsw-alias-label-primary)}",
			".cg-card-reset:disabled{cursor:default}",
			".cg-card-select{border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-3);height:34px;font:inherit;color:var(--dsw-alias-label-primary);border-radius:8px;padding:0 12px;font-size:13px}",
			".cg-card-footer{border-top:1px solid var(--dsw-alias-border-l2);justify-content:flex-end;align-items:center;gap:8px;margin-top:8px;padding:12px 0 4px;display:flex}",
			// 页脚左侧状态位：未保存徽标 + 保存失败文案，占满剩余宽度把按钮推到右侧。
			".cg-card-footStatus{flex:1;min-width:0;align-items:center;gap:8px;display:flex}",
			".cg-card-pending{white-space:nowrap;background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-secondary);border-radius:999px;flex:none;padding:1px 8px;font-size:11px;font-weight:500;line-height:17px}",
			".cg-card-failed{min-width:0;color:var(--dsw-alias-label-error);flex:1;margin:0;font-size:12px;line-height:1.5}",
			".cg-card-discard,.cg-card-save{appearance:none;font:inherit;cursor:pointer;border:1px solid #0000;border-radius:8px;padding:5px 14px;font-size:13px;line-height:1.5}",
			".cg-card-discard{border-color:var(--dsw-alias-border-l2);color:var(--dsw-alias-label-secondary);background:0 0}",
			".cg-card-discard:hover:not(:disabled){color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-label-dimmed)}",
			// 官方配色：实心 = label-primary 背景 + bg-layer-3 文字（此前 brand-primary
			// 背景 + label-primary 文字在部分主题下两者同色，Save 看不见）。
			".cg-card-save{background:var(--dsw-alias-label-primary);color:var(--dsw-alias-bg-layer-3)}",
			".cg-card-discard:disabled,.cg-card-save:disabled{opacity:.4;cursor:default}",
			".cg-card-checkbox{width:16px;height:16px;accent-color:var(--dsw-alias-brand-primary);cursor:pointer}"
		].join("\n");

		// 卡片文案不走 ctx.locale：与 dsh-rules-manager-client 同策略，
		// 双语并排写出，避免为 3 个字段引入 locale 依赖。
		var COPY = {
			title: { zh: "CodeGraph 代码图谱", en: "CodeGraph" },
			description: {
				zh: "codegraph_* 工具、系统提示指引与结构化 prompt 前置注入的开关。",
				en: "codegraph_* tools, prompt guidance, and structural-prompt front-load."
			},
			guideSearch: { zh: "搜索指引（guideSearch）", en: "Search guidance (guideSearch)" },
			guideSearchHint: {
				zh: "在系统提示词里注入高优先级指引，让模型搜代码时优先用 codegraph_* 而不是 grep/read。",
				en: "Injects a high-priority system-prompt section so the model reaches for codegraph_* before grep/read."
			},
			frontload: { zh: "前置注入（frontload）", en: "Front-load context (frontload)" },
			frontloadHint: {
				zh: "结构性 prompt 进入收件箱时自动预跑 explore，把结果以 <codegraph_context> 注入本轮。默认关闭：注入内容会在整个会话窗口中驻留。",
				en: "Pre-runs codegraph_explore on structural prompts and steers the result in as <codegraph_context>. Off by default: the injection lingers in the context window for the session."
			},
			surface: { zh: "工具面（surface）", en: "Tool surface (surface)" },
			surfaceHint: {
				zh: "core 只注册 status/init/sync/explore 共 4 个工具；full 注册全部 13 个。",
				en: "core registers status/init/sync/explore only; full registers all 13 tools."
			},
			optionCore: { zh: "core — 4 个核心工具", en: "core — 4 core tools" },
			optionFull: { zh: "full — 全部 13 个工具", en: "full — all 13 tools" },
			overridden: { zh: "已覆盖", en: "overridden" },
			unsaved: { zh: "未保存", en: "unsaved" },
			fieldOn: { zh: "开启", en: "On" },
			fieldOff: { zh: "关闭", en: "Off" },
			reset: { zh: "重置", en: "reset" },
			discard: { zh: "放弃", en: "Discard" },
			save: { zh: "保存", en: "Save" },
			saving: { zh: "保存中…", en: "Saving…" },
			failed: { zh: "保存未生效，请重试。", en: "The save did not take effect; try again." },
			readonly: {
				zh: "当前连接不接受写入（只读）。",
				en: "This connection does not accept writes (read-only)."
			},
			loading: { zh: "正在读取配置…", en: "Loading configuration…" },
			unavailable: {
				zh: "此部署未把 dsh-codegraph 的配置暴露给本客户端，无法配置。",
				en: "This deployment does not expose the dsh-codegraph configuration to this client; nothing to configure."
			}
		};

		function t(key, locale) {
			var entry = COPY[key];
			return locale === "zh" ? entry.zh : entry.en;
		}

		// ---------- 表单模型（对齐 ui-settings-plugins 的 CardForm 语义）----------
		//
		// staged 编辑只在保存时写入；保存是整批一次原子写，带 revision 围栏，
		// 因此不会再出现「写了一半」的中间态。字段级 overridden 以 user 层是否
		// 携带该键为准（覆盖值等于组合层默认值仍是覆盖）。「重置」= unset
		// （回到组合层/继承层的值）。
		//
		// ctx.configForms.get(ns) 给出宿主投影的这份表单：
		//   snapshot.status  'loading' | 'ready' | 'unavailable'
		//   snapshot.value   已解析的字段值（本插件即 guideSearch/frontload/surface）
		//   snapshot.user    已存下的 user 层（只有被显式覆盖的键才会出现）
		//   snapshot.base    组合层/继承层，unset 后回落到这里
		//   snapshot.revision 下一次写要带的围栏
		//   snapshot.writable 宿主文档是否接受写入（memory 模式恒为 false）
		function createCardController(ctx) {
			var form = ctx.configForms.get(NS);
			var locale = ctx.locale;
			var staged = {}; // field -> { clear: boolean, value?: unknown }
			var dirty = false;
			var saving = false;
			var failed = false;
			var listeners = new Set();
			var snapshot = null;

			form.subscribe(function () { publish(); });
			// 文案跟着语言走。官方做法是在注册 slot 时声明 `locale: NS`，由框架
			// 在语言切换时重新注册；本卡片自己写双语文案，所以自己订阅 locale ——
			// 否则切换语言后标签会一直停在旧语言，直到别的原因触发一次 publish。
			if (locale && typeof locale.subscribe === "function") {
				var offLocale = locale.subscribe(function () { publish(); });
				if (typeof ctx.effect === "function") ctx.effect(function () { return offLocale; });
			}

			// ctx.locale 的快照是 LocaleSnapshot：{ active, locales, revision }。
			// 字段名是 `active`（早期草稿里写的 `locale` 恒为 undefined，卡片因此
			// 一直回落英文）。这里两者都认，并按前缀判断中文——'zh' 与 'zh-CN'
			// 都算中文。
			function currentLocale() {
				var s = locale && locale.getSnapshot ? locale.getSnapshot() : null;
				var active = s ? (s.active !== undefined ? s.active : s.locale) : null;
				return typeof active === "string" && active.slice(0, 2).toLowerCase() === "zh" ? "zh" : "en";
			}

			function publish() {
				var value = buildValue();
				if (snapshot !== null && shallowEqualSnapshot(snapshot, value)) return;
				snapshot = value;
				for (var fn of listeners) fn();
			}

			function shallowEqualSnapshot(a, b) {
				return a.ready === b.ready && a.status === b.status && a.writable === b.writable &&
					a.dirty === b.dirty &&
					a.saving === b.saving && a.failed === b.failed && a.overridden.guideSearch === b.overridden.guideSearch &&
					a.overridden.frontload === b.overridden.frontload && a.overridden.surface === b.overridden.surface &&
					a.value.guideSearch === b.value.guideSearch && a.value.frontload === b.value.frontload &&
					a.value.surface === b.value.surface && a.locale === b.locale;
			}

			function sectionValue(field) {
				var s = form.getSnapshot();
				return s.status === "ready" && s.value ? s.value[field] : undefined;
			}

			// unset 之后字段会回落到组合层/继承层；staged 里一个待提交的 clear
			// 应当就地显示回落后的值，而不是继续显示当前（即将被清掉的）覆盖值。
			function baseValue(field) {
				var base = form.getSnapshot().base;
				if (base !== undefined && base !== null && typeof base === "object" &&
					Object.prototype.hasOwnProperty.call(base, field)) return base[field];
				return sectionValue(field);
			}

			function userLayer() {
				return form.getSnapshot().user;
			}

			function stored(field) {
				var user = userLayer();
				return user !== undefined && user !== null && typeof user === "object" &&
					Object.prototype.hasOwnProperty.call(user, field);
			}

			// staged 编辑三态：undefined = 未动，{ clear: true } = 提交时 unset，
			// { clear: false, value } = 提交时显式写入 value。布尔字段必须支持
			// 「显式写 false」，否则默认 true 的 guideSearch 永远关不掉。
			function stagedValue(field, fallback) {
				var edit = staged[field];
				if (edit === undefined) return fallback(false);
				if (edit.clear) return fallback(true);
				return edit.value;
			}

			function buildValue() {
				var s = form.getSnapshot();
				var loc = currentLocale();
				return {
					ready: s.status === "ready",
					status: s.status,
					writable: s.writable === true,
					dirty: dirty,
					saving: saving,
					failed: failed,
					locale: loc,
					value: {
						guideSearch: stagedValue("guideSearch", function (viaClear) {
							return viaClear ? baseValue("guideSearch") !== false : sectionValue("guideSearch") !== false;
						}) === true,
						frontload: stagedValue("frontload", function (viaClear) {
							return viaClear ? baseValue("frontload") === true : sectionValue("frontload") === true;
						}) === true,
						surface: stagedValue("surface", function (viaClear) {
							var raw = viaClear ? baseValue("surface") : sectionValue("surface");
							return raw === "full" ? "full" : "core";
						})
					},
					overridden: {
						guideSearch: staged.guideSearch === undefined ? stored("guideSearch") : !staged.guideSearch.clear,
						frontload: staged.frontload === undefined ? stored("frontload") : !staged.frontload.clear,
						surface: staged.surface === undefined ? stored("surface") : !staged.surface.clear
					}
				};
			}

			function getSnapshot() {
				return snapshot !== null ? snapshot : (snapshot = buildValue());
			}

			function subscribe(fn) {
				listeners.add(fn);
				return function () { listeners.delete(fn); };
			}

			function stage(field, edit) {
				staged[field] = edit;
				failed = false;
				dirty = true;
				publish();
			}

			// 把 staged 编辑编译成一组 SettingsPathOpView：
			//   { op: 'set', path: [field], value }  /  { op: 'unset', path: [field] }
			// 空勾选框 = 显式写 false（不是 unset）——否则默认值为 true 的字段
			// （guideSearch）永远关不掉，因为 unset 会回落到默认值 true。
			// 清空 user 层的覆盖只走「重置」按钮。
			function compileOps() {
				var ops = [];
				Object.keys(staged).forEach(function (field) {
					var edit = staged[field];
					if (edit.clear) {
						// 未覆盖的字段再 unset 是空写，省掉一次无意义的文档变更。
						if (stored(field)) ops.push({ op: "unset", path: [field] });
						return;
					}
					ops.push({
						op: "set",
						path: [field],
						value: edit.value !== undefined ? edit.value : !edit.clear
					});
				});
				return ops;
			}

			function settle(accepted) {
				if (accepted) {
					// 写入答案会把新 view 折回 mirror 并触发 form 订阅；这里
					// 仅落表单状态。写入失败（被拒绝）时保留草稿供修改。
					staged = {};
					dirty = false;
					saving = false;
					failed = false;
				} else {
					saving = false;
					failed = true;
				}
				publish();
			}

			var actions = {
				// 勾选框 = 显式写布尔值；清除覆盖请用 resetField。
				editBool: function (field, checked) { stage(field, { clear: false, value: checked === true }); },
				editSurface: function (field, value) { stage(field, { clear: false, value: value === "full" ? "full" : "core" }); },
				resetField: function (field) { stage(field, { clear: true }); },
				discard: function () {
					if (!dirty && !failed) return;
					staged = {};
					dirty = false;
					failed = false;
					publish();
				},
				save: function () {
					if (saving || !dirty) return Promise.resolve(false);
					var ops = compileOps();
					if (ops.length === 0) { dirty = false; publish(); return Promise.resolve(true); }
					saving = true;
					failed = false;
					publish();
					// 整批一次原子写：所有字段共享同一个 revision 围栏、同一次
					// 宿主校验与同一次持久化决策。mutate 解析 false 表示宿主
					// 拒绝（或跳过），传输层故障才 reject——两者都算未生效。
					// 返回的 promise 供调用方（与测试）等待结算；onClick 忽略它。
					return Promise.resolve()
						.then(function () { return form.mutate(ops, form.getSnapshot().revision); })
						.then(function (accepted) { settle(accepted === true); return accepted === true; },
							function () { settle(false); return false; });
				}
			};

			return {
				store: { getSnapshot: getSnapshot, subscribe: subscribe },
				actions: actions
			};
		}

		// ---------- 组件 ----------

		function FieldHead(props) {
			return createElement("div", { className: "cg-card-head" },
				createElement("label", { className: "cg-card-label", htmlFor: props.id }, props.label),
				props.overridden ? createElement("span", { className: "cg-card-badges" },
					createElement("span", { className: "cg-card-badge" }, props.overriddenLabel),
					createElement("button", {
						type: "button",
						className: "cg-card-reset",
						disabled: props.disabled,
						onClick: props.onReset
					}, props.resetLabel)
				) : null
			);
		}

		function BoolField(props) {
			return createElement("div", { className: "cg-card-field" },
				createElement(FieldHead, {
					id: props.id,
					label: props.label,
					overridden: props.overridden,
					overriddenLabel: props.overriddenLabel,
					resetLabel: props.resetLabel,
					disabled: props.disabled,
					onReset: props.onReset
				}),
				createElement("label", { style: { display: "flex", alignItems: "center", gap: "8px", cursor: props.disabled ? "default" : "pointer" } },
					createElement("input", {
						id: props.id,
						type: "checkbox",
						className: "cg-card-checkbox",
						checked: props.checked === true,
						disabled: props.disabled,
						onChange: function (e) { props.onChange(e.target.checked); }
					}),
					createElement("span", { style: { fontSize: "13px", color: "var(--dsw-alias-label-secondary)" } },
						props.checked === true ? props.onLabel : props.offLabel)
				),
				createElement("p", { className: "cg-card-hint" }, props.hint)
			);
		}

		function SelectField(props) {
			return createElement("div", { className: "cg-card-field" },
				createElement(FieldHead, {
					id: props.id,
					label: props.label,
					overridden: props.overridden,
					overriddenLabel: props.overriddenLabel,
					resetLabel: props.resetLabel,
					disabled: props.disabled,
					onReset: props.onReset
				}),
				createElement("select", {
					id: props.id,
					className: "cg-card-select",
					value: props.value,
					disabled: props.disabled,
					onChange: function (e) { props.onChange(e.target.value); }
				},
					createElement("option", { value: "core" }, props.coreLabel),
					createElement("option", { value: "full" }, props.fullLabel)),
				createElement("p", { className: "cg-card-hint" }, props.hint)
			);
		}

		// plugins.bundle.config 的页面体：插件管理器在 dsh-codegraph 详情页的
		// 描述与 rows 之间渲染它（view 恒为 'page'），标题与描述由页面自己给出，
		// 因此这里只画字段区 + 页脚（未保存徽标 / 失败文案 / 放弃 / 保存）。
		// staged 编辑在页面切走后保留（控制器活在插件半上，不随组件卸载）。
		function CodeGraphCard(props) {
			var state = props.useCodeGraphCard(function (s) { return s; });
			var locale = state.locale;

			// 契约允许 view: 'summary'（一行摘要）；bundle.config 当前只传 'page'，
			// 这里实现完整以防将来被复用到 row.config 的摘要位。
			if (props.view === "summary") return t("description", locale);

			if (state.status === "loading") {
				return createElement("p", { className: "cg-card-hint" }, t("loading", locale));
			}
			if (!state.ready) {
				return createElement("p", { className: "cg-card-hint" }, t("unavailable", locale));
			}

			var disabled = !state.writable || state.saving;
			var blocked = !state.dirty || state.saving;
			var fields = [
				createElement(BoolField, {
					id: "plugin-config-codegraph-guide-search",
					key: "guideSearch",
					label: t("guideSearch", locale),
					hint: t("guideSearchHint", locale),
					checked: state.value.guideSearch,
					overridden: state.overridden.guideSearch,
					overriddenLabel: t("overridden", locale),
					resetLabel: t("reset", locale),
					onLabel: t("fieldOn", locale),
					offLabel: t("fieldOff", locale),
					disabled: disabled,
					onChange: function (checked) { props.editBool("guideSearch", checked); },
					onReset: function () { props.resetField("guideSearch"); }
				}),
				createElement(BoolField, {
					id: "plugin-config-codegraph-frontload",
					key: "frontload",
					label: t("frontload", locale),
					hint: t("frontloadHint", locale),
					checked: state.value.frontload,
					overridden: state.overridden.frontload,
					overriddenLabel: t("overridden", locale),
					resetLabel: t("reset", locale),
					onLabel: t("fieldOn", locale),
					offLabel: t("fieldOff", locale),
					disabled: disabled,
					onChange: function (checked) { props.editBool("frontload", checked); },
					onReset: function () { props.resetField("frontload"); }
				}),
				createElement(SelectField, {
					id: "plugin-config-codegraph-surface",
					key: "surface",
					label: t("surface", locale),
					hint: t("surfaceHint", locale),
					coreLabel: t("optionCore", locale),
					fullLabel: t("optionFull", locale),
					value: state.value.surface,
					overridden: state.overridden.surface,
					overriddenLabel: t("overridden", locale),
					resetLabel: t("reset", locale),
					disabled: disabled,
					onChange: function (value) { props.editSurface("surface", value); },
					onReset: function () { props.resetField("surface"); }
				})
			];
			return createElement("div", null,
				state.writable ? null : createElement("p", { className: "cg-card-hint" }, t("readonly", locale)),
				fields,
				createElement("div", { className: "cg-card-footer" },
					createElement("span", { className: "cg-card-footStatus" },
						state.dirty ? createElement("span", { className: "cg-card-pending" }, t("unsaved", locale)) : null,
						state.failed ? createElement("span", { className: "cg-card-failed" }, t("failed", locale)) : null),
					createElement("button", {
						type: "button",
						className: "cg-card-discard",
						disabled: !state.dirty || state.saving,
						onClick: props.discard
					}, t("discard", locale)),
					createElement("button", {
						type: "button",
						className: "cg-card-save",
						disabled: blocked,
						onClick: props.save
					}, state.saving ? t("saving", locale) : t("save", locale))));
		}

		// ---------- apply ----------

		// settingsScope 已被移除；connection 随之不再需要——写路径由 configForms
		// 服务的「提供方」fiber 上的 remote.settings 承载，消费方无需自己声明
		// remote 依赖（见 ui-settings/src/client/config-form.ts 的 ConfigForms 注释）。
		var inject = ["slots", "configForms", "locale"];

		function apply(ctx) {
			var tag = document.createElement("style");
			tag.dataset.plugin = "dsh-codegraph";
			tag.textContent = CSS;
			document.head.appendChild(tag);

			var controller = createCardController(ctx);

			// key = 包的 npm 名。插件管理器在 dsh-codegraph 这个 bundle 的详情页
			// 用 pkg.name 派发本槽位：
			//   renderSlot('plugins.bundle.config', { view: 'page' }, { entryKey: pkg.name })
			// config-ledger 也按同一组 key 判断该包「有配置」（决定是否渲染该区段）。
			ctx.slots.inject("plugins.bundle.config", function () {
				return ctx.slots.register({
					name: "plugins.bundle.config",
					key: NS,
					inject: function () {
						return {
							hooks: { codeGraphCard: controller.store },
							...controller.actions
						};
					}
				}, CodeGraphCard);
			});
		}

		exports.apply = apply;
		exports.inject = inject;
		exports.name = "dsh-codegraph";
		return module.exports;
	}
});
