window.__ModuleLoader__.load({
  id: '@local/my-workbench',
  chunk: 'client.wiki.js',
  factory(require) {
    const { createElement: h, Fragment: ReactFragment, Component, useState, useEffect, useMemo, useRef, useId } = require('react');
    const NS = 'donggong-wiki';
    const BASE = '/donggong-wiki';
    const LIMIT = 30;
    // 会话消息里的 [标题](donggong-wiki:note/<id>) 由插件自己接住：默认在右侧栏开笔记页签，会话不消失。
    // <deep-link:begin> 测试脚本按这对标记抽出这一小段单独跑（deeplink.test.mjs），改签名要同步。
    const DEEP_SCHEME = 'donggong-wiki:';
    // 只认两种：note/<id> 直接取数；title/<标题> 交给服务端按标题解析。
    const parseDeepLink = href => {
      const raw = String(href || '').trim();
      if (!raw.toLowerCase().startsWith(DEEP_SCHEME)) return null;
      const path = raw.slice(DEEP_SCHEME.length).split('#')[0].split('?')[0].replace(/^\/+/, '');
      const slash = path.indexOf('/');
      if (slash < 0) return null;
      const kind = path.slice(0, slash).toLowerCase();
      let value = path.slice(slash + 1).trim();
      if (!value) return null;
      try { value = decodeURIComponent(value); } catch { /* 百分号转义不完整时按原文用 */ }
      if (!value) return null;
      if (kind === 'note' || kind === 'id') return { id: value };
      if (kind === 'title') return { title: value };
      return null;
    };
    // <deep-link:end>
    // <query-spec:begin>
    // 正文里的 ```query 代码块：一行一个键，解析成查询规格。键名、中文列名都收。
    const QUERY_COLUMNS = ['title', 'author', 'category', 'tags', 'link', 'status', 'updated'];
    const QUERY_ALIASES = {
      title: 'title', author: 'author', category: 'category', tags: 'tags', link: 'link', status: 'status', updated: 'updated',
      书名: 'title', 标题: 'title', 作者: 'author', 分类: 'category', 标签: 'tags', 豆瓣: 'link', 链接: 'link', 状态: 'status', 更新: 'updated', 时间: 'updated',
    };
    const QUERY_STATUS = { Planning: '待读', Ongoing: '在读', Completed: '读完', 待办: '待办' };
    // 列宽：分类和作者给足宽度，豆瓣只占一小列，免得中文分类被挤成两行。
    const QUERY_WIDTH = { title: '48%', author: '24%', category: '28%', link: '10%', status: '10%' };
    function parseQuerySpec(source, currentTitle) {
      const spec = { tags: [], notTags: [], linksTo: [], fields: [], errors: [], group: [], columns: ['title', 'author', 'category'], sort: 'title', limit: 500, display: 'table', label: '' };
      const fieldName = /^[\p{L}\p{M}\p{N}_.-]{1,64}$/u;
      for (const [index, raw] of String(source || '').split(/\r?\n/u).entries()) {
        const line = raw.trim();
        if (!line || line.startsWith('#') || line.startsWith('//')) continue;
        const invalid = message => spec.errors.push(`第 ${index + 1} 行：${message}`);
        const at = line.indexOf(':');
        if (at < 1) { invalid('应写成「键: 值」'); continue; }
        const key = line.slice(0, at).trim().toLowerCase();
        const value = line.slice(at + 1).trim();
        if (!value) { invalid(`「${key}」缺少值`); continue; }
        const items = value.split(/[,，]/u);
        if (key === 'tag' || key === 'tags') {
          for (const item of items) if (item.trim()) spec.tags.push(item.trim());
        } else if (key === 'notag' || key === 'exclude') {
          for (const item of items) if (item.trim()) spec.notTags.push(item.trim());
        } else if (key === 'links-to') {
          const title = value === '@self' ? currentTitle : value;
          if (title) spec.linksTo.push(title);
          else invalid('@self 只可用于有标题上下文的笔记正文');
        } else if (key === 'field' || key === 'has-field') {
          const eq = value.indexOf('=');
          const name = (key === 'field' && eq >= 0 ? value.slice(0, eq) : value).trim();
          const expected = eq >= 0 ? value.slice(eq + 1).trim() : '';
          if (!fieldName.test(name) || (key === 'field' && !expected)) invalid(key === 'field' ? '应写成 field: 字段名=整值' : '应写成 has-field: 字段名');
          else spec.fields.push(key === 'field' ? { name, value: expected } : { name });
        } else if (key === 'group') {
          for (const item of items) {
            const piece = item.trim();
            if (!piece) continue;
            const eq = piece.indexOf('=');
            const tag = (eq > 0 ? piece.slice(0, eq) : piece).trim();
            const label = (eq > 0 ? piece.slice(eq + 1) : QUERY_STATUS[tag] || tag).trim();
            if (tag) spec.group.push({ tag, label: label || tag });
          }
        } else if (key === 'columns' || key === 'column') {
          const columns = items.map(item => QUERY_ALIASES[item.trim().toLowerCase()]).filter(name => QUERY_COLUMNS.includes(name));
          if (columns.length) spec.columns = [...new Set(columns)];
        } else if (key === 'display' || key === '展示') {
          const mode = value.toLowerCase();
          if (mode === 'list' || mode === '列表') spec.display = 'list';
          else if (mode === 'inline' || mode === '横排' || mode === '行内') spec.display = 'inline';
          else if (mode === 'table' || mode === '表格') spec.display = 'table';
        } else if (key === 'label' || key === '标签名') {
          spec.label = value.slice(0, 40);
        } else if (key === 'sort') {
          const order = value.toLowerCase();
          if (order === 'updated' || order === 'title') spec.sort = order;
          else invalid('sort 只支持 title 或 updated');
        } else if (key === 'limit') {
          const size = Number(value);
          if (/^\d+$/u.test(value) && Number.isSafeInteger(size) && size > 0) spec.limit = Math.min(2000, size);
          else invalid('limit 应为正整数');
        } else {
          invalid(`不认识「${key}」`);
        }
      }
      if (!spec.errors.length && ![spec.tags, spec.notTags, spec.linksTo, spec.fields].some(values => values.length)) {
        spec.errors.push('请至少写一个筛选条件：tag、notag、links-to、field 或 has-field。');
      }
      return spec;
    }
    // </query-spec:end>
    // 右侧栏里那种页签的类型 id：正文和标题都按它登记。
    const NOTE_TAB_ID = 'donggong-wiki-note';
    // 页面没挂载时把目标排在队里，挂载后消费一次；已挂载则直接推给订阅者。
    const deepLink = { pending: null, listeners: new Set() };
    const reachDeep = target => {
      if (!target) return;
      deepLink.pending = target;
      for (const notify of [...deepLink.listeners]) { try { notify(target); } catch { /* 单个订阅者出错不拦别的 */ } }
      if (deepLink.listeners.size) deepLink.pending = null;
    };
    const subscribeDeep = notify => {
      deepLink.listeners.add(notify);
      return () => { deepLink.listeners.delete(notify); };
    };
    // 旧 TiddlyWiki 的 Home 页收藏的导航标签：首页导轨置顶显示。
    const PINNED_TAGS = ['跨境电商', 'Ongoing', 'People', '产品经理', '摄影', 'Book', 'Enterprise', 'Course', 'Software'];
    const zh = {
      title: 'Wiki', browse: '浏览',
      section: 'Wiki 功能', home: '首页', read: '浏览', ask: '知识问答', directory: '条目目录',
      search: '搜索标题、正文或标签', library: '来源库', all: '全部来源库',
      loading: '正在加载…', retry: '重试', refresh: '刷新状态', prev: '上一页', next: '下一页',
      refreshList: '刷新',
      range: '{from}–{to} / {total} 条', noNotes: '没有找到条目。', openNote: '从目录选一条笔记阅读。',
      noteTab: 'Wiki 笔记', openInWiki: '在 Wiki 里打开',
      missing: '没有找到条目：{title}',
      back: '返回上一条', provenance: '原始来源', goOriginal: '打开原条目', asset: '下载附件',
      tags: '标签', backlinks: '引用此条目的笔记', noBacklinks: '暂无反向链接。', noText: '此条目无文字正文。',
      versionCount: '{count} 个版本',
      history: '版本历史', noHistory: '还没有历史版本；覆盖、追加、改名或删除时会自动存档。', historyView: '查看', historyRestore: '恢复此版本', historyRestored: '已恢复到该版本。',
      versionSameAsPrev: '正文同 rev {rev}', versionSameAsCurrent: '这份正文与当前版本相同（这一版只改了标签或标题）。', versionTags: '这一版的标签',
      askHint: '从本地 Wiki 检索材料，由局域网模型作答。请点开来源核对。',
      question: '你的问题', askSubmit: '提问', askPlaceholder: '输入问题，例如：曾国藩的日课十二条是什么？', asking: '正在检索并生成回答…', sources: '参考来源',
      noSources: '模型没有返回可跳转的来源。', noAnswer: '模型未返回回答正文。',
      genericError: '请求失败，请重试。', badResponse: '服务未返回有效数据。',
      layer: '数据层', layerAll: '全部', layerCurated: '整理层', layerRaw: '原始层',
      curatedBadge: '整理层', rawBadge: '原始层',
      homeHint: '首页按最近更新与标签浏览原始笔记；整理层是流水线产出的主题页，可单独切换查看。',
      refreshing: '更新中… ',
      homeSearch: '在首页表格里过滤标题、正文或标签', go: '搜索', noTags: '还没有任何标签。',
      homeAllNotes: '全部笔记', homeClear: '清除', tagMore: '全部 {count} 个标签 ›', tagCollapse: '收起标签',
      colTitle: '标题', colExcerpt: '摘要', colTags: '标签', colUpdated: '更新',
      tagCloud: '标签', tagTotal: '共 {count} 个标签',
      tagPreview: '标签「{tag}」的笔记',
      tagFilter: '按标签筛选', allTagsOption: '全部标签', tagActive: '正在按标签「{tag}」筛选', libraryActive: '来源库「{wiki}」', clearTag: '清除', pinnedTags: '关注',
      updatedAt: '最近更新 {date}',
      createdAt: '创建于 {date}', modifiedAt: '更新于 {date}', openTag: '按标签「{tag}」浏览',
      backToList: '返回目录',
      backHome: '返回首页',
      backAsk: '返回问答',
      restartHint: '这个能力由 DSH 宿主提供，改动后需要重启一次 DSH 才会生效。',
      queryTotal: '共 {count} 条', queryEmpty: '没有符合条件的条目。', queryOther: '未分类',
      queryCol_title: '书名', queryCol_author: '作者', queryCol_category: '分类', queryCol_tags: '标签', queryCol_link: '豆瓣', queryCol_status: '状态', queryCol_updated: '更新',
      queryStatus_Planning: '待读', queryStatus_Ongoing: '在读', queryStatus_Completed: '读完', queryStatus_待办: '待办',
      sessionTab: '工作台', sessionTitle: '本会话工作台', sessionHint: '查看本会话（含子代理）对 Wiki、Daily 和笔记的检索、读取和更改记录。',
      sourceAll: '全部来源', sourceWiki: 'Wiki', sourceDaily: 'Daily', sourceNote: '笔记', sourceFilter: '按来源筛选',
      sRenamed: '改名', sRestored: '恢复', sHits: '命中条目',
      sNoMatch: '最近的活动里没有符合筛选条件的记录。', sClearFilter: '清除筛选',
      sProduced: '产生', sRead: '读取', sSearched: '检索', sDeleted: '删除', sSession: '涉及会话',
      sEmpty: '本会话还没有工作台活动。', sRefresh: '刷新', sOpen: '查看', sGone: '已删除/不存在', sLocal: '全会话统计 · 列表最多显示最近 500 条',
    };

    const css = [
      '.dgw{height:100%;min-height:0;display:flex;flex-direction:column;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-base);container-type:inline-size;overflow:hidden}',
      '.dgw *{box-sizing:border-box}',
      '.dgw h1,.dgw h2,.dgw h3,.dgw p{margin:0}',
      '.dgw h1{font-size:17px;line-height:1.3}.dgw h2{font-size:17px;line-height:1.35}.dgw h3{font-size:14px}',
      '.dgw-head{padding:11px 18px;border-bottom:1px solid var(--dsw-alias-border-l2);display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:10px}',
      '.dgw-heading{display:grid;gap:2px}.dgw-muted{color:var(--dsw-alias-label-secondary)}.dgw-small{font-size:.86em}',
      '.dgw-bar{display:flex;align-items:center;flex-wrap:wrap;gap:8px}.dgw-spread{justify-content:space-between}',
      '.dgw-grid{min-height:0;flex:1;display:grid;grid-template-columns:minmax(0,1fr) 236px}',
      '.dgw .dgw-pick{flex:1;min-width:0;text-align:left;line-height:1.35;padding:6px;border:0;border-radius:5px;background:transparent;display:grid;gap:3px}',
      '.dgw-pick-title{font-weight:600;overflow-wrap:anywhere}.dgw-excerpt{overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical}',
      '.dgw-nav{min-height:0;display:flex;flex-direction:column;border-left:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1)}',
      '.dgw-nav-head{display:grid;gap:6px;padding:10px 10px 9px;border-bottom:1px solid var(--dsw-alias-border-l2)}',
      '.dgw .dgw-nav-head input{height:28px;padding:0 8px;font-size:12.5px;border-radius:6px;background:var(--dsw-alias-bg-base)}',
      '.dgw .dgw-nav-head select{width:100%;height:26px;padding:0 6px;font-size:12px;border-radius:6px;background:var(--dsw-alias-bg-base)}',
      '.dgw-nav-note{display:flex;align-items:center;justify-content:space-between;gap:6px;font-size:11px;color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums}',
      '.dgw .dgw-nav-refresh{border:0;background:none;padding:0;font-size:11px;color:var(--dsw-alias-label-secondary)}',
      '.dgw-list{min-height:0;flex:1;overflow:auto;display:flex;flex-direction:column;gap:1px;padding:4px 6px}',
      '.dgw-list-state{padding:16px 8px;font-size:12px;color:var(--dsw-alias-label-secondary);display:grid;gap:8px}',
      '.dgw .dgw-entry{display:block;width:100%;text-align:left;border:0;border-radius:6px;background:transparent;padding:5px 8px 6px;font:inherit;line-height:1.4}',
      '.dgw .dgw-entry[aria-current=true]{background:var(--dsw-alias-bg-multi-select);box-shadow:inset 2px 0 0 var(--dsw-alias-state-business-primary)}',
      '.dgw-entry-title{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;font-size:12.8px;font-weight:500}',
      '.dgw .dgw-entry[aria-current=true] .dgw-entry-title{color:var(--dsw-alias-state-business-primary);font-weight:600}',
      '.dgw-entry-meta{display:flex;flex-wrap:wrap;gap:0 7px;margin-top:2px;font-size:11px;color:var(--dsw-alias-label-tertiary)}',
      '.dgw-entry-meta b{font-weight:400;color:var(--dsw-alias-label-secondary)}',
      '.dgw-nav-foot{display:flex;align-items:center;justify-content:space-between;gap:6px;padding:6px 10px;border-top:1px solid var(--dsw-alias-border-l2);font-size:11.5px;color:var(--dsw-alias-label-tertiary)}',
      '.dgw .dgw-nav-foot button{border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-base);border-radius:5px;padding:2px 8px;font-size:11.5px}',
      '.dgw-content{min-width:0;min-height:0;overflow:auto}',
      '.dgw-sheet{max-width:820px;margin:0 auto;padding:22px 36px 56px;overflow-wrap:anywhere}',
      '.dgw-note-sheet{max-width:1320px;padding-inline:clamp(16px,4%,48px)}',
      '.dgw[aria-busy=true] .dgw-sheet{opacity:.72;transition:opacity .12s}',
      '.dgw-notice{display:flex;align-items:center;gap:12px;padding:8px 16px;font-size:12.5px;color:var(--dsw-alias-state-error-primary);border-bottom:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-multi-select)}',
      '.dgw-idle{padding:90px 0;text-align:center;font-size:13px;color:var(--dsw-alias-label-secondary)}',
      '.dgw-crash{padding:24px;gap:10px;font-size:13px}.dgw-crash pre{white-space:pre-wrap;font-size:12px;color:var(--dsw-alias-state-error-primary)}',
      '.dgw-seg{display:inline-flex;border:1px solid var(--dsw-alias-border-l2);border-radius:6px;overflow:hidden}',
      '.dgw .dgw-crumb .dgw-seg button{border:0;border-radius:0;background:transparent;padding:3px 12px;font-size:11.5px;color:var(--dsw-alias-label-secondary)}',
      '.dgw .dgw-crumb .dgw-seg button[aria-pressed=true]{background:var(--dsw-alias-bg-multi-select);color:var(--dsw-alias-label-primary);font-weight:600;opacity:1}',
      '.dgw .dgw-crumb .dgw-seg button:disabled{opacity:.9;cursor:default}',
      '.dgw-crumb{display:flex;gap:10px;align-items:center;margin-bottom:14px;font-size:12px;color:var(--dsw-alias-label-secondary)}',
      '.dgw .dgw-crumb button{border:0;background:none;padding:0;font-size:12px;color:var(--dsw-alias-state-business-primary)}',
      '.dgw-sheet-head{padding-bottom:14px;border-bottom:1px solid var(--dsw-alias-border-l2)}',
      '.dgw .dgw-note-title{font-size:clamp(20px,3.4cqi,24px);line-height:1.3;font-weight:650;letter-spacing:-.01em}',
      '.dgw-note-meta{display:flex;flex-wrap:wrap;align-items:center;gap:6px 10px;margin-top:8px;font-size:11.5px;color:var(--dsw-alias-label-secondary)}',
      '.dgw-chips{display:flex;flex-wrap:wrap;gap:6px;margin-top:10px}',
      '.dgw-note-head-row{display:flex;flex-wrap:wrap;align-items:center;gap:6px 16px;margin-top:8px}',
      '.dgw-note-head-row>.dgw-chips-wrap{min-width:0;max-width:100%}',
      '.dgw-note-head-row .dgw-chips{align-items:center;margin-top:0}',
      '.dgw-note-tags{display:flex;flex-wrap:wrap;gap:6px;min-width:0}',
      '.dgw-note-head-row>.dgw-note-times{margin:0;margin-inline-start:auto;justify-content:flex-end;text-align:end;min-width:0}',
      '.dgw-chips-wrap{position:relative} .dgw-tag-pop::before{content:"";position:absolute;left:0;right:0;top:-10px;height:10px} .dgw-tag-pop{position:absolute;top:100%;left:0;z-index:6;margin-top:2px;min-width:220px;max-width:340px;padding:10px;display:grid;gap:6px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-base);box-shadow:0 8px 24px rgba(0,0,0,.12)}',
      '.dgw-tag-pop-head{display:flex;justify-content:space-between;gap:10px;font-size:11.5px;color:var(--dsw-alias-label-secondary)}',
      '.dgw-tag-pop-list{list-style:none;margin:0;padding:0;display:grid;gap:2px}',
      '.dgw .dgw-tag-pop-link{border:0;background:none;padding:2px 0;text-align:left;font-size:12.5px;color:var(--dsw-alias-label-primary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.dgw .dgw-tag-pop-link:hover{background:none;color:var(--dsw-alias-state-business-primary)}',
      '.dgw .dgw-tag-pop-all{border:0;background:none;padding:4px 0 0;font-size:11.5px;color:var(--dsw-alias-state-business-primary);border-top:1px solid var(--dsw-alias-border-l2)}',
      '.dgw-tagpage{max-height:none}.dgw .dgw-tagpage-link{border:0;background:none;padding:2px 0;font-size:14px;color:var(--dsw-alias-label-primary);text-align:left}',
      '.dgw .dgw-tagpage-link:hover{background:none;color:var(--dsw-alias-state-business-primary)}',
      '.dgw-sec{margin-top:30px;padding-top:16px;border-top:1px solid var(--dsw-alias-border-l2)}',
      '.dgw-sec>h3{font-size:11.5px;letter-spacing:.08em;color:var(--dsw-alias-label-tertiary);font-weight:600;margin:0 0 8px}',
      '.dgw-sec-quiet{margin-top:22px;padding-top:12px}',
      '.dgw .dgw-sec-toggle{border:0;background:none;padding:0;display:flex;align-items:center;gap:6px;font-size:11.5px;letter-spacing:.08em;color:var(--dsw-alias-label-tertiary);cursor:pointer}',
      '.dgw .dgw-sec-toggle:hover{background:none;color:var(--dsw-alias-label-secondary)}',
      '.dgw-caret{font-size:9px;line-height:1;color:var(--dsw-alias-label-tertiary)}',
      '.dgw-sec-count{font-size:10px;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-tertiary);opacity:.85}',
      '.dgw-version{margin-top:12px;display:grid;gap:6px}',
      // 版本正文挂在被点开的那一行下面，占满整行，别再被 flex 挤成一小块。
      '.dgw-revs li>.dgw-version{flex:1 0 100%;margin:2px 0 6px;padding:4px 0 2px 10px;border-left:2px solid var(--dsw-alias-border-l2)}',
      '.dgw-sec-row{display:flex;flex-wrap:wrap;align-items:center;gap:4px 10px;font-size:12px;color:var(--dsw-alias-label-secondary)}',
      '.dgw .dgw-sec-row button{border:0;background:none;padding:0;font-size:12px}',
      '.dgw-revs{list-style:none;margin:0;padding:0;display:grid;gap:6px;font-size:12px;color:var(--dsw-alias-label-secondary)}',
      '.dgw-revs li{display:flex;flex-wrap:wrap;align-items:center;gap:4px 8px}',
      '.dgw .dgw-revs button.dgw-link{border:0;background:none;padding:0;color:var(--dsw-alias-state-business-primary);text-decoration:underline;text-underline-offset:2px;font-size:12px}',
      '.dgw-tabs{display:flex;align-items:center;gap:2px} .dgw .dgw-tabs button{border:0;background:transparent;padding:4px 9px;font-size:12.5px;border-radius:5px}',
      '.dgw .dgw-tabs button[aria-pressed=true]{background:var(--dsw-alias-bg-multi-select);color:var(--dsw-alias-state-business-primary);font-weight:600}',
      '.dgw-rev-actions{display:flex;gap:6px}',
      '.dgw .dgw-revs button{border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-base);border-radius:5px;padding:1px 7px;font-size:11.5px}',
      '.dgw-ask-form{display:grid;gap:8px;margin-top:22px}',
      '.dgw-ask-label{font-size:11.5px;letter-spacing:.06em;color:var(--dsw-alias-label-tertiary)}',
      '.dgw .dgw-ask-form textarea{min-height:120px;padding:10px 12px;font-size:13.5px;line-height:1.7;border-radius:8px;background:var(--dsw-alias-bg-base)}',
      '.dgw-ask-actions{display:flex;align-items:center;justify-content:flex-end;gap:10px}',
      '.dgw .dgw-primary{background:var(--dsw-alias-state-business-primary);color:#fff;border:1px solid transparent;border-radius:6px;padding:6px 18px;font-size:13px;font-weight:600}',
      '.dgw .dgw-primary:hover:not(:disabled){background:var(--dsw-alias-state-business-primary);filter:brightness(1.08)}',
      '.dgw .dgw-primary:disabled{opacity:.5}',
      '.dgw .dgw-progress{width:100%;height:3px;margin-top:14px;accent-color:var(--dsw-alias-state-business-primary)}',
      '.dgw-answer{margin-top:26px;padding-top:20px;border-top:1px solid var(--dsw-alias-border-l2)}.dgw-answer .dgw-copy{margin-top:0}',
      '.dgw .dgw-sources button{border:0;background:none;padding:0;text-align:left;font:inherit}',
      '.dgw .dgw-sources button:hover{background:none;color:var(--dsw-alias-state-business-primary)}',
      '.dgw-sources{list-style:none;margin:0;padding:0;display:grid;gap:10px}',
      '.dgw-sources li{display:grid;grid-template-columns:18px minmax(0,1fr);gap:8px;align-items:start}',
      '.dgw-src-n{font-size:11px;line-height:1.6;color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums}',
      '.dgw-src-body{display:grid;gap:1px;min-width:0}',
      '.dgw .dgw-src-title{font-size:12.5px;text-align:left}',
      '.dgw-src-wiki{font-size:11px;color:var(--dsw-alias-label-tertiary)}',
      '.dgw-src-excerpt{margin:2px 0 0;font-size:12px;line-height:1.6;color:var(--dsw-alias-label-secondary);overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical}',
      '.dgw-card{border:1px solid var(--dsw-alias-border-l2);border-radius:10px;padding:12px 14px;display:grid;gap:9px;background:var(--dsw-alias-bg-layer-1)}',
      '.dgw-tag{display:inline-block;border-radius:999px;padding:2px 8px;background:var(--dsw-alias-bg-multi-select)}',
      '.dgw button,.dgw input,.dgw select,.dgw textarea{font:inherit;color:inherit;background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l2);border-radius:7px;min-width:0}',
      '.dgw input:not([type=checkbox]),.dgw select,.dgw textarea{padding:7px 9px;width:100%}',
      '.dgw textarea{resize:vertical;min-height:92px}.dgw button{padding:5px 10px;cursor:pointer;line-height:1.4}',
      '.dgw button:hover:not(:disabled),.dgw button[aria-pressed=true]{background:var(--dsw-alias-bg-multi-select)}',
      '.dgw button[aria-pressed=true]{font-weight:650;border-color:var(--dsw-alias-border-selected)}',
      '.dgw button:disabled{color:var(--dsw-alias-label-tertiary);opacity:.65;cursor:not-allowed}',
      '.dgw :is(a,button,input,textarea,select):focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:2px}',
      '.dgw .dgw-home-title{padding:0;border:0;border-radius:2px;background:none;line-height:inherit}',
      '.dgw .dgw-home-title:hover:not(:disabled){background:none;text-decoration:underline;text-underline-offset:3px}',
      '.dgw .dgw-link,.dgw a{color:var(--dsw-alias-state-business-primary);text-decoration:underline;text-underline-offset:2px}',
      '.dgw .dgw-link{padding:0;border:0;border-radius:2px;background:none;text-align:left;line-height:inherit;display:inline;overflow-wrap:anywhere}',
      '.dgw-error{color:var(--dsw-alias-state-error-primary)}.dgw-status{color:var(--dsw-alias-label-secondary)}',
      '.dgw-copy{line-height:1.85;font-size:1.04em;max-width:72ch;margin-top:20px;color:var(--dsw-alias-label-primary)}.dgw-copy>*+*:not(h1):not(h2):not(h3):not(h4):not(h5):not(h6){margin-top:.9em!important}',
      // 主面板笔记：文字维持舒适行长，表格、代码和图片使用整张阅读页的可用宽度。
      '.dgw-note-sheet>.dgw-copy{max-width:none;container:dgw-note-body/inline-size}',
      '.dgw-note-sheet>.dgw-copy>:is(p,ul,ol,blockquote,h1,h2,h3,h4,h5,h6,hr,.dgw-query-list,.dgw-query-inline){max-width:86ch;max-width:46ic}',
      '.dgw-copy :is(h1,h2,h3,h4,h5,h6){line-height:1.4;margin-top:1.7em;margin-bottom:.3em}.dgw-copy>*:first-child{margin-top:0}',
      '.dgw-copy :is(h2,h3){font-size:1.16em;line-height:1.4;margin-top:1.9em;padding-bottom:.28em;border-bottom:1px solid var(--dsw-alias-border-l2);font-weight:650}',
      '.dgw-copy h4{font-size:1.03em;font-weight:650;margin-top:1.5em}',
      '.dgw-copy :is(ul,ol){margin-top:.35em}.dgw-copy li{margin-top:.22em}.dgw-copy li :is(ul,ol){margin-bottom:.2em}',
      '.dgw-copy li.dgw-task{list-style:none;margin-left:-1.2em}',
      '.dgw-copy .dgw-task-row{display:flex;align-items:flex-start;gap:.45em}.dgw-copy .dgw-task-row>input[type=checkbox]{flex:none;width:1em;height:1em;padding:0;margin:.4em 0 0}.dgw-copy .dgw-task-row>.dgw-literal{min-width:0;overflow-wrap:anywhere}',
      '.dgw-copy pre{padding:10px 12px;overflow:auto;border-radius:8px;background:var(--dsw-alias-bg-multi-select);margin:0}',
      '.dgw-copy code{background:var(--dsw-alias-bg-multi-select);border-radius:4px;padding:1px 3px}.dgw-copy pre code{padding:0;background:none}',
      '.dgw-copy blockquote{padding:4px 12px;border-left:3px solid var(--dsw-alias-border-selected);margin:0;color:var(--dsw-alias-label-secondary)}',
      '.dgw-copy .dgw-figure{display:block;max-width:100%;margin:.7em 0}',
      '.dgw-copy .dgw-img{display:block;max-width:100%;max-height:78vh;width:auto;height:auto;margin:0 auto;border-radius:8px;background:var(--dsw-alias-bg-multi-select)}',
      // 连续图片行排成左右双栏：作品集一屏能看到成对的两张，而不是一路往下滚。
      '.dgw-gallery{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px;align-items:start;margin:.9em 0}',
      '.dgw-gallery .dgw-figure{margin:0}',
      '.dgw-gallery .dgw-img{width:100%;height:auto;max-height:none;margin:0}',
      '.dgw-gallery>:last-child:nth-child(odd){grid-column:1/-1}',
      '@media (max-width:560px){.dgw-gallery{grid-template-columns:minmax(0,1fr)}}',
      '@container dgw-note-body (max-width:560px){.dgw-gallery{grid-template-columns:minmax(0,1fr)}}',
      '.dgw-copy :is(ul,ol){margin:0;padding-left:1.6em}.dgw-copy hr{border:0;border-top:1px solid var(--dsw-alias-border-l2)}',
      '.dgw-table{overflow:auto}.dgw-table table{border-collapse:collapse}.dgw-table :is(th,td){padding:4px 8px;border:1px solid var(--dsw-alias-border-l2);text-align:left}',
      '.dgw-note-sheet>.dgw-copy>.dgw-table :is(th,td){overflow-wrap:normal}',
      '.dgw-note-sheet>.dgw-copy>.dgw-table .dgw-link{overflow-wrap:inherit}',
      '.dgw-table th{background:var(--dsw-alias-bg-multi-select)}.dgw-literal{white-space:pre-wrap}',
      '.dgw-rows{margin:0;padding-left:1.4em;display:grid;gap:8px}.dgw-rows p{margin-top:2px}',
      '.dgw-kpis{display:flex;flex-wrap:wrap;gap:8px 16px;align-items:center}.dgw progress{width:100%;height:4px;accent-color:var(--dsw-alias-state-business-primary)}',
      '.dgw table.dgw-table{border-collapse:collapse;width:auto}.dgw table.dgw-table :is(th,td){padding:5px 14px;border:1px solid var(--dsw-alias-border-l2);text-align:left}.dgw table.dgw-table th{background:var(--dsw-alias-bg-multi-select);font-weight:600}',
      '.dgw-query{margin:8px 0 16px}.dgw-query table{width:100%}',
      '.dgw-query-head{display:flex;align-items:center;gap:10px;font-size:12px;color:var(--dsw-alias-label-secondary);margin:2px 0 6px}',
      '.dgw-query-head button{border:0;background:none;padding:0;font-size:12px;color:var(--dsw-alias-label-secondary);text-decoration:underline}',
      '.dgw-query-group{font-size:13px;margin:16px 0 6px;color:var(--dsw-alias-label-secondary);font-weight:600}',
      '.dgw-query-empty{color:var(--dsw-alias-label-secondary);font-size:12.5px}',
      '.dgw .dgw-query-list ul{margin:2px 0 2px;padding-left:20px}',
      '.dgw .dgw-query-inline{margin:4px 0 10px;line-height:1.95}',
      '.dgw .dgw-query-inline .dgw-query-label{font-weight:600;margin-right:2px}',
      '.dgw .dgw-query-inline .dgw-query-label::before{content:"•";margin-right:.55em;color:var(--dsw-alias-label-secondary)}',
      '.dgw .dgw-query-list li{margin:1px 0;line-height:1.75;font-size:14px}',
      '.dgw .dgw-query .dgw-table{border:1px solid var(--dsw-alias-border-l2);border-radius:6px;overflow:auto}',
      '.dgw .dgw-query table{width:100%;border-collapse:collapse;font-size:14px}',
      '.dgw .dgw-query :is(th,td){padding:5px 10px;border:0;border-bottom:1px solid var(--dsw-alias-border-l2);line-height:1.45;vertical-align:top}',
      '.dgw .dgw-query thead th{background:color-mix(in oklab,var(--dsw-alias-label-primary) 6%,transparent);font-weight:600;white-space:nowrap;color:var(--dsw-alias-label-secondary)}',
      '.dgw .dgw-query tbody tr:last-child td{border-bottom:0}',
      '.dgw .dgw-query tbody tr:nth-child(even){background:color-mix(in oklab,var(--dsw-alias-label-primary) 5%,transparent)}',
      '.dgw .dgw-query tbody tr:hover{background:color-mix(in oklab,var(--dsw-alias-label-primary) 9%,transparent)}',
      '.dgw .dgw-query td:nth-child(n+2){color:var(--dsw-alias-label-secondary);font-size:13px}',
      '.dgw .dgw-query .dgw-q-updated{white-space:nowrap;text-align:right;width:1%;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-tertiary)}',
      '.dgw-activity{list-style:none;padding-left:0}.dgw-activity>li{display:grid;gap:6px}.dgw-activity .dgw-pick{display:flex;align-items:baseline;gap:8px;width:100%;text-align:left;border:1px solid transparent}.dgw-activity .dgw-tag{flex:none}',
      '.dgw-session .dgw-sheet{max-width:88ch}',
      '.dgw-stats{display:flex;align-items:baseline;gap:22px;padding:4px 0 14px;border-bottom:1px solid var(--dsw-alias-border-l2);margin-bottom:6px}',
      '.dgw .dgw-stat{display:flex;align-items:baseline;gap:6px;border:0;background:none;padding:3px 6px;border-radius:6px;cursor:pointer}',
      '.dgw .dgw-stat:hover{background:var(--dsw-alias-bg-multi-select)}',
      '.dgw .dgw-stat[data-on=true]{background:var(--dsw-alias-bg-multi-select);box-shadow:inset 0 -2px 0 var(--dsw-alias-state-business-primary)}',
      '.dgw-stat-clear{margin-top:8px}',
      '.dgw-stat b{font-size:20px;font-weight:600;font-variant-numeric:tabular-nums;line-height:1}',
      '.dgw-stat span{font-size:11.5px;color:var(--dsw-alias-label-tertiary)}',
      '.dgw-stat[data-kind=write] b{color:var(--dsw-alias-state-success-primary,#2f9e44)}',
      '.dgw-stat[data-kind=delete] b{color:var(--dsw-alias-state-error-primary)}',
      '.dgw-stat-note{margin-left:auto;font-size:11.5px;color:var(--dsw-alias-label-tertiary)}',
      '.dgw-activity>li{border-bottom:1px solid var(--dsw-alias-border-l1)}',
      '.dgw-activity .dgw-pick{padding:9px 4px;border:0;border-radius:6px;gap:10px}',
      '.dgw-activity button.dgw-pick:hover{background:var(--dsw-alias-bg-multi-select)}',
      '.dgw-source-filter{display:flex;flex-wrap:wrap;gap:6px;margin:10px 0}.dgw-source-filter button[aria-pressed=true]{background:var(--dsw-alias-bg-multi-select);color:var(--dsw-alias-label-primary)}',
      '.dgw-activity-source{flex:none;display:inline-block;padding:2px 6px;border:1px solid var(--dsw-alias-border-l2);border-radius:5px;color:var(--dsw-alias-label-secondary);font-size:11px;line-height:1.3}',
      '.dgw-activity-hits>li{padding:4px 0}.dgw-activity-hits .dgw-copy{margin-top:0;font-size:inherit}',
      '@container (max-width:480px){.dgw-activity .dgw-pick{flex-wrap:wrap}.dgw-activity .dgw-when{flex-basis:100%;text-align:right}}',
      '.dgw-act{flex:none;width:34px;font-size:11px;color:var(--dsw-alias-label-tertiary);letter-spacing:.06em}',
      '.dgw-activity .dgw-pick[data-action=created] .dgw-act,.dgw-activity .dgw-pick[data-action=updated] .dgw-act,.dgw-activity .dgw-pick[data-action=appended] .dgw-act{color:var(--dsw-alias-state-success-primary,#2f9e44)}',
      '.dgw-activity .dgw-pick[data-action=deleted] .dgw-act{color:var(--dsw-alias-state-error-primary)}',
      '.dgw-pick-title{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:13.5px}',
      '.dgw-when{flex:none;font-size:11.5px;color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums}',
      '.dgw-grid[data-view=home]{grid-template-columns:minmax(0,1fr)}',
      '.dgw-note-meta{display:flex;flex-wrap:wrap;align-items:center;gap:5px 8px}',
      // 首页：左侧标签导轨 + 右侧密集表格，对齐 TiddlyWiki 的浏览密度。
      '.dgw-grid[data-view=home] .dgw-content{padding:0;overflow:hidden;display:flex;flex-direction:column;min-height:0}',
      '.dgw-grid[data-view=ask]{grid-template-columns:minmax(0,1fr)}',
      '.dgw-home{flex:1;min-height:0;font-size:13px;line-height:1.45;display:grid;grid-template-columns:184px minmax(0,1fr);overflow:hidden}',
      '.dgw-rail{min-height:0;display:flex;flex-direction:column;border-right:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1)}',
      '.dgw-rail-head{display:flex;justify-content:space-between;align-items:center;gap:8px;padding:8px 12px 6px;font-size:11.5px;letter-spacing:.04em;color:var(--dsw-alias-label-secondary);border-bottom:1px solid var(--dsw-alias-border-l2)}',
      '.dgw-count{font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-tertiary)}',
      '.dgw-rail-list{flex:1;min-height:0;overflow:auto;padding:5px 6px 10px}',
      '.dgw .dgw-rail-tag{display:flex;width:100%;align-items:baseline;justify-content:space-between;gap:6px;text-align:left;padding:3px 7px;border:0;border-radius:4px;background:transparent;font-size:12.5px;font-weight:400;color:var(--dsw-alias-label-primary)}',
      '.dgw-rail-tag>span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.dgw-rail-tag>span.dgw-rail-child{padding-left:12px;opacity:.9}',
      '.dgw-rail-row{display:flex;align-items:center;gap:0}',
      '.dgw-rail-row .dgw-rail-tag{flex:1;min-width:0}',
      '.dgw-rail-row[data-active=true] .dgw-rail-caret{color:var(--dsw-alias-state-business-primary)}',
      '.dgw .dgw-rail-caret{flex:none;width:14px;padding:2px 0;border:0;background:none;font-size:8px;line-height:1;color:var(--dsw-alias-label-tertiary);cursor:pointer}',
      '.dgw .dgw-rail-caret:hover{background:none;color:var(--dsw-alias-label-primary)}',
      '.dgw .dgw-rail-tag.dgw-rail-leaf{margin-left:16px}',
      '.dgw-rail-childrow{padding-left:24px!important}',
      '.dgw-rail-tag em{font-style:normal;font-size:11.5px;color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums;flex:none}',
      '.dgw .dgw-rail-tag:hover{background:var(--dsw-alias-bg-multi-select)}',
      '.dgw .dgw-rail-tag[aria-pressed=true]{background:var(--dsw-alias-bg-multi-select);color:var(--dsw-alias-state-business-primary);font-weight:600}',
      '.dgw-rail-tag[aria-pressed=true] em{color:inherit;opacity:.75}',
      '.dgw-rail-sec{padding:9px 8px 3px;font-size:10.5px;letter-spacing:.08em;color:var(--dsw-alias-label-tertiary)}',
      '.dgw .dgw-rail-pin{font-weight:650}',
      '.dgw .dgw-rail-pin>span::before{content:"★";margin-right:5px;font-size:9px;color:var(--dsw-alias-state-business-primary);vertical-align:1px}',
      '.dgw .dgw-rail-more{color:var(--dsw-alias-label-secondary);justify-content:flex-start;margin-top:3px;border-top:1px solid var(--dsw-alias-border-l2);border-radius:0;padding-top:6px}',
      '.dgw-main{min-width:0;min-height:0;display:flex;flex-direction:column}',
      '.dgw-toolbar{display:flex;align-items:center;gap:6px;padding:7px 12px;border-bottom:1px solid var(--dsw-alias-border-l2);flex-wrap:wrap}',
      '.dgw .dgw-search{flex:1 1 240px;max-width:420px;padding:3px 8px;font-size:12.5px}',
      '.dgw .dgw-tool{border:1px solid var(--dsw-alias-border-l2);border-radius:5px;padding:3px 8px;font-size:12.5px;background:var(--dsw-alias-bg-base)}',
      '.dgw .dgw-tool[data-on=true]{background:var(--dsw-alias-bg-multi-select);font-weight:600;color:var(--dsw-alias-state-business-primary)}',
      '.dgw-spacer{flex:1}',
      '.dgw-meta{font-size:12px;color:var(--dsw-alias-label-secondary);white-space:nowrap;font-variant-numeric:tabular-nums}',
      '.dgw-scroll{flex:1;min-height:0;overflow:auto}',
      'table.dgw-dense{width:100%;border-collapse:collapse;table-layout:fixed}',
      'table.dgw-dense th{position:sticky;top:0;z-index:1;background:var(--dsw-alias-bg-layer-1);border-bottom:1px solid var(--dsw-alias-border-l2);font-size:11.5px;font-weight:600;color:var(--dsw-alias-label-secondary);text-align:left;padding:5px 10px;white-space:nowrap}',
      'table.dgw-dense td{border-bottom:1px solid var(--dsw-alias-border-l2);padding:4px 10px;vertical-align:baseline;overflow:hidden;white-space:nowrap;text-overflow:ellipsis}',
      'table.dgw-dense tbody tr{cursor:pointer}',
      'table.dgw-dense tbody tr:hover{background:var(--dsw-alias-bg-multi-select)}',
      'table.dgw-dense .c-title{width:28%}table.dgw-dense .c-tags{width:21%}table.dgw-dense .c-time{width:92px}',
      'table.dgw-dense td.c-title{font-weight:500;color:var(--dsw-alias-label-primary)}',
      'table.dgw-dense tbody tr:hover td.c-title{color:var(--dsw-alias-state-business-primary)}',
      'table.dgw-dense .dgw-rowtitle{padding:0;border:0;border-radius:2px;background:none;font:inherit;font-weight:inherit;color:inherit;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;text-align:left}',
      'table.dgw-dense td.c-excerpt{color:var(--dsw-alias-label-secondary);font-size:12.5px}',
      'table.dgw-dense td.c-time{color:var(--dsw-alias-label-tertiary);font-size:11.5px;font-variant-numeric:tabular-nums;text-align:right}',
      'table.dgw-dense th.c-time{text-align:right}',
      '.dgw-tg{display:inline-block;margin-right:6px;color:var(--dsw-alias-label-secondary);font-size:11.5px}',
      '.dgw-tg::before{content:"#"}',
      '.dgw .dgw-tagbtn{border:0;padding:1px 8px;border-radius:999px;background:var(--dsw-alias-bg-multi-select);font-size:.92em;line-height:1.7}',
      '.dgw-empty{display:grid;place-items:center;gap:8px;padding:40px 0;color:var(--dsw-alias-label-secondary);font-size:12.5px}',
      '.dgw-pager{display:flex;align-items:center;justify-content:flex-end;gap:8px;padding:6px 12px;border-top:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);flex:none}',
      '.dgw .dgw-pager button{border:1px solid var(--dsw-alias-border-l2);border-radius:5px;background:var(--dsw-alias-bg-base);padding:2px 9px;font-size:12px}',
      '@container (max-width:900px){.dgw-home{grid-template-columns:1fr}.dgw-rail{display:none}}',
      '@container (max-width:760px){table.dgw-dense .c-excerpt{display:none}}',
      '@container (max-width:630px){.dgw-head{padding:12px}.dgw-grid{display:flex;flex-direction:column;overflow:auto}',
      '.dgw-grid[data-note=true] .dgw-nav{display:none}',
      '.dgw-note-sheet{padding:4px 4px 28px}',
      '.dgw-grid[data-view=browse][data-note=false] .dgw-content{display:none}',
      '.dgw-nav{flex:none;border-right:0;border-bottom:1px solid var(--dsw-alias-border-l2)}.dgw-list{max-height:45vh}',
      '.dgw-nav-head,.dgw-nav-foot{padding:8px 12px}.dgw-content{min-height:auto;overflow:visible;padding:16px 12px 24px}}',
    ].join('\n');

    async function api(action, fields, signal) {
      const response = await fetch(BASE + '/api', {
        method: 'POST', credentials: 'same-origin', signal,
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': NS },
        body: JSON.stringify({ action, ...fields }),
      });
      let payload;
      try { payload = await response.json(); } catch (error) {
        if (error?.name === 'AbortError') throw error;
        throw new Error(response.ok ? zh.badResponse : `HTTP ${response.status}`);
      }
      if (!response.ok || payload?.ok === false) throw new Error(payload?.error || `HTTP ${response.status}`);
      return payload;
    }

    async function activityApi(action, fields) {
      const response = await fetch('/my-workbench/api', { method: 'POST', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'my-workbench' },
        body: JSON.stringify({ action, ...fields }),
      });
      const payload = await response.json();
      if (!response.ok || !payload.ok) throw new Error(payload.error || zh.genericError);
      return payload.result;
    }

    const list = value => Array.isArray(value) ? value : [];
    const noteWiki = note => note?.source?.wiki || note?.wiki || '';
    const displayDate = value => {
      if (!value) return '';
      const date = new Date(value);
      return Number.isNaN(date.getTime()) ? '' : date.toLocaleString('zh-CN');
    };
    // 首页表格要的是紧凑时间戳，不是完整本地化串。
    const stampShort = value => {
      if (!value) return '';
      const date = new Date(value);
      if (Number.isNaN(date.getTime())) return '';
      const pad = number => String(number).padStart(2, '0');
      return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
    };
    // TiddlyWiki stamps look like 20261119121551364; turn one into an ISO instant before display.
    const stampDate = value => {
      const text = typeof value === 'string' ? value : '';
      const match = /^(\d{4})(\d{2})(\d{2})(?:(\d{2})(\d{2})(\d{2})(\d{3})?)?$/.exec(text);
      return match ? `${match[1]}-${match[2]}-${match[3]}T${match[4] ?? '00'}:${match[5] ?? '00'}:${match[6] ?? '00'}` : text;
    };
    // <markup:begin>
    const externalHref = target => {
      if (typeof target !== 'string' || !/^https?:\/\//i.test(target)) return null;
      try { const url = new URL(target); return url.username || url.password ? null : url.href; } catch { return null; }
    };
    const sourceHref = target => externalHref(target);
    const external = (href, text, props) => h('a', { href, target: '_blank', rel: 'noopener noreferrer', ...props }, text);
    const button = (text, onClick, props) => h('button', { type: 'button', onClick, ...props }, text);
    const link = (text, onClick, props) => button(text, onClick, { className: 'dgw-link', ...props });
    const errorLine = error => error ? h('p', { className: 'dgw-error', role: 'alert' }, error) : null;
    const statusLine = text => h('p', { className: 'dgw-status', role: 'status' }, text);
    // A new host action 404s until the DSH process reloads the plugin's Host half.
    const restartHint = error => /未知操作|unknown action/i.test(error || '') ? statusLine(zh.restartHint) : null;

    // Deliberately small renderer: tags are constructed by React, never taken from the note.
    // Embedded assets and arbitrary HTML are not loaded; explicit HTTP(S) links are opt-in.
    // 图片只认显式 http(s)：不加载 data:/javascript:，远程图懒加载且不带 referrer。
    function picture(src, alt, key) {
      const href = externalHref(String(src ?? '').trim().replace(/^<|>$/g, ''));
      if (!href) return alt || src || '';
      return h('a', { key, className: 'dgw-figure', href, target: '_blank', rel: 'noopener noreferrer', title: alt || href },
        h('img', { className: 'dgw-img', src: href, alt: alt || '', loading: 'lazy', decoding: 'async', referrerPolicy: 'no-referrer' }));
    }
    function inline(text, openTitle, depth = 0, staticPreview = false) {
      // Bound each regex pass so a long, unmatched run of formatting delimiters cannot freeze the page.
      if (text.length > 20000) {
        const chunks = [];
        for (let i = 0; i < text.length;) {
          let end = Math.min(text.length, i + 20000);
          if (end < text.length && /[\ud800-\udbff]/.test(text[end - 1])) end--;
          const newline = text.lastIndexOf('\n', end - 1);
          if (end < text.length && newline > i) end = newline + 1;
          chunks.push(h(ReactFragment, { key: i }, inline(text.slice(i, end), openTitle, depth, staticPreview)));
          i = end;
        }
        return chunks;
      }
      const result = [];
      const matcher = /(`+)([^`\n]+)\1|\[img([^\[\]\n]*)\[([^\]\n]+)\]\]|!?\[\[([^\]\n]+)\]\]|\{\{([^{}\n]+)\}\}|(!?)\[([^\]\n]*)\]\((<[^<>\n]+>|[^\s)]+(?:\([^()\n]*\)[^\s)]*)?)\)|(\*\*|__|~~|''|\/\/|\*|_)([^\n]+?)\10|(https?:\/\/[^\s<>()"'，。；、）】]+)/g;
      let last = 0;
      for (const match of text.matchAll(matcher)) {
        const [raw, ticks, code, imgAttrs, imgUrl, wikiLink, transclusion, bang, label, url, marker, styled, bare] = match;
        const key = match.index;
        if (key > last) result.push(text.slice(last, key));
        if (ticks) result.push(h('code', { key }, code));
        else if (imgUrl) result.push(staticPreview ? '图片' : picture(imgUrl, '', key));
        else if (wikiLink || transclusion) {
          const [labelText, target] = (wikiLink || transclusion).split('|', 2).map(value => value.trim());
          const title = target || labelText;
          // TiddlyWiki writes external links as [[text|https://…]]; a bare [[title]] stays an in-wiki link.
          const href = externalHref(title);
          if (href) result.push(external(href, labelText || href, { key }));
          else if (openTitle && title) result.push(link(labelText || title, () => openTitle(title), { key }));
          else result.push(labelText || title);
        } else if (label !== undefined) {
          const href = externalHref(url.replace(/^<|>$/g, ''));
          if (bang) result.push(staticPreview ? (label || '图片') : picture(href, label, key));
          else result.push(href ? external(href, label || href, { key }) : raw);
        } else if (bare) {
          const href = externalHref(bare);
          result.push(href ? external(href, bare, { key }) : bare);
        } else {
          const tag = marker === '~~' ? 'del' : ['**', '__', "''"].includes(marker) ? 'strong' : 'em';
          // Emphasis can contain links and code; keep recursion bounded for pasted markup.
          result.push(h(tag, { key }, depth < 8 ? inline(styled, openTitle, depth + 1, staticPreview) : styled));
        }
        last = key + raw.length;
      }
      if (last < text.length) result.push(text.slice(last));
      return result;
    }

    const fence = /^ {0,3}(`{3,}|~{3,})(.*)$/;
    // 独占一行的图片（Markdown 或旧 TiddlyWiki 写法）：连续多行合成一组双栏图廊。
    const imageLine = /^ {0,3}(?:!\[([^\]\n]*)\]\((<[^<>\n]+>|[^\s)]+(?:\([^()\n]*\)[^\s)]*)?)\)|\[img([^\[\]\n]*)\[([^\]\n]+)\]\])\s*$/;
    // Markdown headings use "#", TiddlyWiki headings use "!" only — in WikiText a leading "#" is a list item.
    const headingMarkdown = /^ {0,3}(#{1,6}|!{1,6})\s+(.+?)\s*#*$/;
    const headingWikitext = /^ {0,3}(!{1,6})\s+(.+?)\s*$/;
    const bullet = /^([ \t]*)([-+*]|\d{1,8}[.)])\s+(.+)$/;
    const wikiBullet = /^([ \t]*)([*#]{1,12})\s+(.+)$/;
    const quote = /^ {0,3}>\s?(.*)$/;
    const rule = /^ {0,3}(?:-{3,}|\*{3,}|_{3,})\s*$/;
    const tableDivider = /^\s*\|?\s*:?-{3,}:?(?:\s*\|\s*:?-{3,}:?)+\s*\|?\s*$/;
    const cells = line => {
      const row = line.trim().replace(/^\|/, '');
      const values = [];
      let start = 0;
      const cell = end => row.slice(start, end).trim().replace(/\\\|/g, '|');
      // A wiki link alias or an escaped pipe belongs to the cell, not to the table.
      for (const match of row.matchAll(/\\\||\[\[[^\[\]\n]+\]\]|\|/g)) {
        if (match[0] !== '|') continue;
        values.push(cell(match.index));
        start = match.index + 1;
      }
      if (start < row.length) values.push(cell(row.length));
      return values;
    };
    const indentOf = value => value.replace(/\t/g, '    ').length;
    const listAt = (line, wikitext) => {
      if (wikitext) {
        const wiki = line.match(wikiBullet);
        if (wiki) return { indent: indentOf(wiki[1]) + wiki[2].length, ordered: wiki[2].endsWith('#'), marker: '1.', text: wiki[3] };
      }
      const match = line.match(bullet);
      return match ? { indent: indentOf(match[1]), ordered: /^\d/.test(match[2]), marker: match[2], text: match[3] } : null;
    };
    // A YAML header is file format, not prose: never render it even if a body slips through unparsed.
    const stripHeader = rows => {
      if ((rows[0] ?? '').trim() !== '---') return rows;
      for (let i = 1; i < Math.min(rows.length, 120); i += 1) if (rows[i].trim() === '---') return rows.slice(i + 1);
      return rows;
    };
    function renderBlocks(text, openTitle, dialect, currentTitle, { staticPreview = false } = {}) {
      const rows = stripHeader(text.replace(/\r\n?/g, '\n').split('\n'));
      const wikitext = dialect === 'wikitext';
      const heading = wikitext ? headingWikitext : headingMarkdown;
      const listLine = line => listAt(line, wikitext);
      const blocks = [];
      const rich = value => inline(value, openTitle, 0, staticPreview);
      const tableAt = i => rows[i].includes('|') && tableDivider.test(rows[i + 1] || '');
      const blockAt = i => [fence, heading, quote, rule, imageLine].some(pattern => pattern.test(rows[i])) || tableAt(i);
      const starts = i => Boolean(listLine(rows[i])) || blockAt(i);
      // Indented bullets become real nested lists; task markers become checkboxes.
      function renderList(start) {
        const base = listLine(rows[start]);
        const entries = [];
        let i = start;
        while (i < rows.length) {
          const item = listLine(rows[i]);
          if (!item || item.indent < base.indent) break;
          if (item.indent > base.indent) {
            const [nested, next] = renderList(i);
            if (entries.length) entries[entries.length - 1].children.push(nested);
            i = next;
            continue;
          }
          if (item.ordered !== base.ordered) break;
          const task = /^\[([ xX])\]\s+([\s\S]*)$/.exec(item.text);
          const entry = { key: i, task: task ? task[1].toLowerCase() === 'x' : null, text: task ? task[2] : item.text, children: [] };
          i += 1;
          // Continuation lines belong to the item until a blank line or a new block starts.
          while (i < rows.length && rows[i].trim() && !listLine(rows[i]) && !blockAt(i)) {
            entry.text += '\n' + rows[i].trim();
            i += 1;
          }
          entries.push(entry);
        }
        const startAt = base.ordered ? parseInt(base.marker, 10) : NaN;
        return [h(base.ordered ? 'ol' : 'ul', { key: 'list-' + start, start: Number.isSafeInteger(startAt) ? startAt : undefined },
          entries.map(entry => h('li', { key: entry.key, className: entry.task === null ? undefined : 'dgw-task' },
            entry.task === null ? h('span', { className: 'dgw-literal' }, rich(entry.text))
              : h('div', { className: 'dgw-task-row' },
                h('input', { type: 'checkbox', checked: entry.task, readOnly: true, disabled: true, tabIndex: -1 }),
                h('span', { className: 'dgw-literal' }, rich(entry.text))),
            entry.children))), i];
      }
      for (let i = 0; i < rows.length;) {
        const key = i, line = rows[i];
        if (!line.trim()) { i++; continue; }
        const fenced = line.match(fence);
        const hdr = line.match(heading);
        if (fenced) {
          const delim = fenced[1];
          const code = [];
          i++;
          while (i < rows.length) {
            const end = rows[i].match(fence);
            if (end && end[1][0] === delim[0] && end[1].length >= delim.length && !end[2].trim()) { i++; break; }
            code.push(rows[i++]);
          }
          const info = fenced[2].trim();
          // ```query 是原生查询块：按标签筛选、按列出表格，数据在打开笔记时实时取。
          if (!staticPreview && /^query\b/iu.test(info)) blocks.push(h(QueryBlock, { key, spec: parseQuerySpec(code.join('\n'), currentTitle), openTitle }));
          else blocks.push(h('pre', { key }, h('code', null, code.join('\n'))));
        } else if (hdr) {
          i++; blocks.push(h('h' + Math.min(6, 1 + hdr[1].length), { key }, rich(hdr[2])));
        } else if (rule.test(line)) {
          i++; blocks.push(h('hr', { key }));
        } else if (tableAt(i)) {
          const columns = cells(line);
          i += 2;
          const data = [];
          while (i < rows.length && rows[i].includes('|') && ![fence, heading, bullet, quote, rule].some(pattern => pattern.test(rows[i]))) {
            data.push(cells(rows[i++]));
          }
          blocks.push(h('div', { key, className: 'dgw-table' }, h('table', null,
            h('thead', null, h('tr', null, columns.map((value, c) => h('th', { key: c, scope: 'col' }, rich(value))))),
            h('tbody', null, data.map((row, r) => h('tr', { key: r }, columns.map((_, c) => h('td', { key: c }, rich(row[c] || '')))))))));
        } else if (quote.test(line)) {
          const body = [];
          while (i < rows.length && quote.test(rows[i])) body.push(rows[i++].match(quote)[1]);
          blocks.push(h('blockquote', { key, className: wikitext ? 'dgw-literal' : undefined }, rich(body.join('\n'))));
        } else if (listLine(line)) {
          const [node, next] = renderList(i);
          blocks.push(node);
          i = next;
        } else if (imageLine.test(line)) {
          const gallery = [];
          while (i < rows.length) {
            const shot = rows[i].match(imageLine);
            if (!shot) break;
            gallery.push(staticPreview ? h('p', { key: i, className: 'dgw-muted' }, shot[1] || '图片')
              : picture(shot[2] || shot[4] || '', shot[1] || '', 'shot-' + i));
            i += 1;
          }
          // 单张图保持原样（整行宽），只有成组时才切成双栏。
          blocks.push(gallery.length > 1 ? h('div', { key, className: 'dgw-gallery' }, gallery) : gallery[0]);
        } else {
          const paragraph = [rows[i++]];
          while (i < rows.length && rows[i].trim() && !starts(i)) paragraph.push(rows[i++]);
          blocks.push(h('p', { key, className: wikitext ? 'dgw-literal' : undefined }, rich(paragraph.join('\n'))));
        }
      }
      return blocks;
    }
    // Older search records stored a flat excerpt. Recover explicit task breaks only for a leading task list.
    function activityExcerpt(hit) {
      const text = hit.excerpt || '';
      if (hit.markdown || /[\r\n]/.test(text) || !/^[-+*] \[[ xX]\]\s/.test(text)) return text;
      return text.replace(/ +(?=[-+*] \[[ xX]\]\s)/g, '\n');
    }
    // <markup:end>

    // 正文第一行常常又写了一遍标题（# 标题），页头已经有标题了，这里去掉，避免一页两个大标题。
    const stripDuplicateTitle = (text, title) => {
      if (!title) return text;
      const lines = String(text).split('\n');
      let at = 0;
      while (at < lines.length && !lines[at].trim()) at += 1;
      if (at >= lines.length) return text;
      const heading = /^#\s+(.+?)\s*#*\s*$/.exec(lines[at]);
      if (!heading) return text;
      const squeeze = value => String(value).normalize('NFKC').replace(/\s+/g, '').toLowerCase();
      if (squeeze(heading[1]) !== squeeze(title)) return text;
      return [...lines.slice(0, at), ...lines.slice(at + 1)].join('\n');
    };

    function DocumentBody({ text, format, openTitle, title }) {
      // 正文只在换笔记时重建一次：返回来源、标签预览、回到列表都不必重排 Markdown。
      const openRef = useRef(openTitle);
      openRef.current = openTitle;
      const empty = typeof text !== 'string' || !text.trim();
      const plain = format === 'plain' || format === 'text/plain' || format === 'binary';
      const body = useMemo(() => {
        if (empty) return null;
        const open = title => openRef.current?.(title);
        const body = stripDuplicateTitle(text, title);
        return plain ? h('p', { className: 'dgw-literal' }, inline(body, open))
          // 正文已统一转成 Markdown（2026-12-12 清理），wikitext 方言会把 ## 当有序列表，导致层级丢失。
          : renderBlocks(body, open, 'markdown', title);
      }, [text, plain, empty, title]);
      return empty ? null : h('div', { className: 'dgw-copy' }, body);
    }

    // Prose that is known to be Markdown (answers, topic pages, saved versions) uses the same renderer.
    function Rich({ text, openTitle, dialect, currentTitle, staticPreview }) {
      if (typeof text !== 'string' || !text.trim()) return null;
      return h('div', { className: 'dgw-copy' }, renderBlocks(text, openTitle, dialect, currentTitle, { staticPreview }));
    }

    function useRequest(action, fields, enabled = true, delay = 0) {
      const key = enabled ? JSON.stringify(fields || {}) : null;
      const [result, setResult] = useState({});
      const [revision, setRevision] = useState(0);
      // 保留上一次成功的数据：重新请求时不要清空界面，避免每次都闪「正在加载」。
      const lastValue = useRef(undefined);
      const lastShape = useRef(null);
      const shapeOf = (act, value) => {
        if (value === null) return null;
        try {
          const fields = JSON.parse(value);
          delete fields.offset;
          delete fields.limit;
          return act + '|' + JSON.stringify(fields);
        } catch { return act + '|' + value; }
      };
      useEffect(() => {
        if (key === null) return;
        const controller = new AbortController();
        const timer = setTimeout(async () => {
          try {
            const value = await api(action, JSON.parse(key), controller.signal);
            if (!controller.signal.aborted) {
              lastValue.current = value;
              lastShape.current = shapeOf(action, key);
              setResult({ key, revision, value });
            }
          } catch (error) {
            if (!controller.signal.aborted) setResult({ key, revision, error: error?.message || zh.genericError });
          }
        }, delay);
        return () => { clearTimeout(timer); controller.abort(); };
      }, [action, key, delay, revision]);
      const current = key !== null && result.key === key && result.revision === revision;
      const sameShape = key === null || lastShape.current === shapeOf(action, key);
      const pending = key !== null && !current;
      return { value: current ? result.value : (sameShape ? lastValue.current : undefined), error: current ? result.error : '',
        pending, busy: pending && lastValue.current === undefined, retry: () => setRevision(value => value + 1) };
    }

    // ```query 块：按标签筛选笔记，按列渲染成表格；group 按标签分组。
    function QueryBlock({ spec, openTitle }) {
      const request = useRequest('query', { tags: spec.tags, notTags: spec.notTags, linksTo: spec.linksTo, fields: spec.fields, sort: spec.sort, limit: spec.limit }, !spec.errors.length);
      if (spec.errors.length) return h('div', { className: 'dgw-query' }, errorLine(`查询块：${spec.errors.slice(0, 3).join('；')}`));
      const items = list(request.value?.items);
      const total = Number.isSafeInteger(request.value?.total) ? request.value.total : items.length;
      if (request.busy && !items.length) return h('div', { className: 'dgw-query' }, statusLine(zh.loading));
      if (request.error) return h('div', { className: 'dgw-query' }, errorLine(request.error), restartHint(request.error), button(zh.retry, request.retry));
      // display: list —— 只列链接，不套表格（读书方法这类短清单用）。
      // display: inline —— 一行横排的链接串，前面可带 label。
      if (spec.display === 'inline') {
        const parts = [];
        items.forEach((note, index) => {
          if (index) parts.push('、');
          const text = note.fields?.caption || note.title;
          parts.push(openTitle ? link(text, () => openTitle(note.title), { key: note.id }) : text);
        });
        return h('p', { className: 'dgw-query dgw-query-inline' },
          spec.label ? h('span', { className: 'dgw-query-label' }, spec.label + '：') : null,
          items.length ? parts : h('span', { className: 'dgw-query-empty' }, zh.queryEmpty));
      }
      if (spec.display === 'list') {
        return h('div', { className: 'dgw-query dgw-query-list' },
          items.length
            ? h('ul', null, items.map(note => h('li', { key: note.id },
                openTitle ? link(note.fields?.caption || note.title, () => openTitle(note.title)) : (note.fields?.caption || note.title))))
            : h('p', { className: 'dgw-query-empty' }, zh.queryEmpty));
      }
      const ignored = ['Book', 'Planning', 'Completed', 'Ongoing', '待办', ...spec.tags, ...spec.notTags, ...spec.group.map(group => group.tag)];
      const exactHidden = new Set(ignored.filter(tag => !tag.endsWith('*')));
      const families = ignored.filter(tag => tag.endsWith('*')).map(tag => tag.slice(0, -1));
      // 分类列：去掉查询标签与状态标签；查询用了 Book* 时，Book/传记 只显示子类「传记」。
      const categoryOf = note => list(note.tags)
        .filter(tag => !exactHidden.has(tag) && !tag.startsWith('ws/'))
        .map(tag => { for (const base of families) if (tag.startsWith(base + '/')) return tag.slice(base.length + 1); return tag; })
        .join(' · ');
      const statusOf = note => list(note.tags).map(tag => QUERY_STATUS[tag]).find(Boolean) || '';
      const valueOf = (note, column) => {
        if (column === 'title') return note.fields?.caption || note.title;
        if (column === 'author') return note.fields?.author || '';
        if (column === 'category') return categoryOf(note);
        if (column === 'tags') return list(note.tags).map(tag => '#' + tag).join(' ');
        if (column === 'status') return statusOf(note);
        if (column === 'updated') return stampShort(note.updatedAt || note.modified);
        if (column === 'link') { const href = externalHref(note.fields?.link); return href ? external(href, '豆瓣') : ''; }
        return '';
      };
      // 单元格走同一套行内渲染：作者里的 [[人名]] 会变成可点链接（正文里怎么写，表格里就怎么显示）。
      const cell = (note, column) => {
        const value = valueOf(note, column);
        if (column === 'title' && openTitle) return link(value, () => openTitle(note.title));
        if (column === 'link') return value;
        return inline(String(value ?? ''), openTitle);
      };
      const sections = [];
      if (spec.group.length) {
        const seen = new Set();
        for (const group of spec.group) {
          const rows = items.filter(note => list(note.tags).includes(group.tag) && !seen.has(note.id));
          for (const row of rows) seen.add(row.id);
          sections.push({ key: group.tag, label: group.label, rows });
        }
        const rest = items.filter(note => !seen.has(note.id));
        if (rest.length) sections.push({ key: 'rest', label: zh.queryOther, rows: rest });
      } else {
        sections.push({ key: 'all', label: '', rows: items });
      }
      const filled = sections.filter(section => section.rows.length);
      const table = section => h('div', { className: 'dgw-table' }, h('table', null,
        h('thead', null, h('tr', null, spec.columns.map(column => h('th', { key: column, scope: 'col', className: 'dgw-q-' + column, style: QUERY_WIDTH[column] ? { width: QUERY_WIDTH[column] } : undefined }, zh['queryCol_' + column] || column)))),
        h('tbody', null, section.rows.map(note => h('tr', { key: note.id }, spec.columns.map(column => h('td', { key: column, className: 'dgw-q-' + column }, cell(note, column))))))));
      return h('div', { className: 'dgw-query' },
        h('div', { className: 'dgw-query-head' },
          h('span', null, zh.queryTotal.replace('{count}', String(total))),
          button(zh.refreshList, request.retry, { disabled: request.pending })),
        filled.length
          ? filled.map(section => h(ReactFragment, { key: section.key },
              section.label ? h('h4', { className: 'dgw-query-group' }, section.label + '（' + section.rows.length + '）') : null,
              table(section)))
          : h('p', { className: 'dgw-query-empty' }, zh.queryEmpty));
    }
    function Catalog({ t, data, filter, onFilter, note, openId, refresh }) {
      const searchId = useId();
      const items = list(data.value?.items);
      const total = data.value?.total || 0;
      const active = filter.tag;
      const pages = Math.max(1, Math.ceil(total / LIMIT));
      return h('aside', { className: 'dgw-nav', 'aria-label': t('directory') },
        h('div', { className: 'dgw-nav-head' },
          h('input', { id: searchId, type: 'search', value: filter.query, placeholder: t('search'), 'aria-label': t('search'), onChange: event => onFilter({ query: event.target.value }) }),

          h('div', { className: 'dgw-nav-note' },
            h('span', null, t('range', { from: total ? filter.offset + 1 : 0, to: Math.min(filter.offset + LIMIT, total), total })),
            refresh && h('button', { type: 'button', className: 'dgw-nav-refresh', onClick: refresh, disabled: data.busy }, t('refreshList'))),
          active && h('div', { className: 'dgw-nav-note' },
            h('span', null, t('tagActive', { tag: active })),
            h('button', { type: 'button', className: 'dgw-nav-refresh', onClick: () => onFilter({ tag: '' }) }, t('clearTag'))),
          filter.wiki && h('div', { className: 'dgw-nav-note' },
            h('span', null, t('libraryActive', { wiki: filter.wiki })),
            h('button', { type: 'button', className: 'dgw-nav-refresh', onClick: () => onFilter({ wiki: '' }) }, t('clearTag')))),
        h('div', { className: 'dgw-list', 'aria-busy': data.busy },
          data.busy && !items.length ? h('p', { className: 'dgw-list-state' }, t('loading'))
            : data.error ? h('div', { className: 'dgw-list-state' }, errorLine(data.error), restartHint(data.error), button(t('retry'), data.retry))
              : items.length ? items.map(item => h('button', { key: item.id, type: 'button', className: 'dgw-entry', 'aria-current': note?.id === item.id ? 'true' : undefined, onClick: () => openId(item.id, item.title) },
                h('span', { className: 'dgw-entry-title' }, item.title),
                h('span', { className: 'dgw-entry-meta' },
                  item.layer === 'curated' && h('span', { className: 'dgw-tag' }, t('curatedBadge')),
                  item.modified && h('span', null, stampShort(item.modified)),
                  list(item.tags).slice(0, 3).map(tag => h('b', { key: tag }, '#' + tag)))))
                : h('p', { className: 'dgw-list-state' }, t('noNotes'))),
        h('div', { className: 'dgw-nav-foot' },
          button(t('prev'), () => onFilter({ offset: Math.max(0, filter.offset - LIMIT) }), { disabled: data.pending || filter.offset === 0 }),
          h('span', null, `${Math.floor(filter.offset / LIMIT) + 1} / ${pages}`),
          button(t('next'), () => onFilter({ offset: filter.offset + LIMIT }), { disabled: data.pending || filter.offset + LIMIT >= total })));
    }
    // 标签页：某个标签下的全部笔记，点条目进正文。
    function TagPage({ t, tag, data, openId, onClear }) {
      const items = list(data.value?.items);
      const total = data.value?.total || 0;
      return h('section', { className: 'dgw-sheet' },
        h('header', { className: 'dgw-sheet-head' },
          h('h2', { className: 'dgw-note-title' }, `#${tag}`),
          h('div', { className: 'dgw-note-meta' }, `${total} 篇 · 最近更新的在前`),
          h('div', { className: 'dgw-chips' }, h('button', { type: 'button', className: 'dgw-tagbtn', onClick: onClear }, t('clearTag')))),
        data.busy ? statusLine(t('loading'))
          : data.error ? errorLine(data.error)
            : !items.length ? statusLine(t('noNotes'))
              : h('ul', { className: 'dgw-revs dgw-tagpage' }, items.map(item => h('li', { key: item.id },
                h('button', { type: 'button', className: 'dgw-tagpage-link', onClick: () => openId(item.id, item.title) }, item.title),
                item.modified && h('span', { className: 'dgw-muted dgw-small' }, stampShort(item.modified))))));
    }

    function Article({ t, note, navigation, retryNav, onClose, closeLabel, openId, openTitle, backlinks, headingRef, onReverted, onTag, perf }) {
      const [history, setHistory] = useState({ busy: false, items: [], error: '' });
      const [version, setVersion] = useState(null);
      const [historyBusy, setHistoryBusy] = useState(false);
      const [historyNonce, setHistoryNonce] = useState(0);
      const [showHistory, setShowHistory] = useState(false);
      const [allHistory, setAllHistory] = useState(false);
      const [preview, setPreview] = useState(null);
      const previewTimer = useRef(null);
      const previewSeq = useRef(0);
      const showTagPreview = tag => {
        clearTimeout(previewTimer.current);
        const seq = previewSeq.current + 1;
        previewSeq.current = seq;
        previewTimer.current = setTimeout(async () => {
          setPreview({ tag, items: [], total: 0, busy: true });
          try {
            const page = await api('list', { tag, limit: 6 });
            if (seq !== previewSeq.current) return;
            setPreview({ tag, items: list(page.items), total: page.total || 0, busy: false });
          } catch { if (seq === previewSeq.current) setPreview({ tag, items: [], total: 0, busy: false }); }
        }, 150);
      };
      // 鼠标从标签移到浮层要经过空隙，离开时延迟收起，浮层内再撤销延迟。
      const hideTimer = useRef(null);
      const scheduleHide = () => { clearTimeout(hideTimer.current); hideTimer.current = setTimeout(() => { previewSeq.current += 1; setPreview(null); }, 260); };
      const cancelHide = () => clearTimeout(hideTimer.current);
      useEffect(() => () => { clearTimeout(previewTimer.current); clearTimeout(hideTimer.current); }, []);
      useEffect(() => { setPreview(null); }, [note?.id]);
      const versionSeq = useRef(0);
      const noteRef = useRef(null);
      noteRef.current = note?.id ?? null;
      useEffect(() => {
        let alive = true;
        versionSeq.current += 1;
        setVersion(null);
        if (!note?.id) { setHistory({ busy: false, items: [], error: '' }); return undefined; }
        setHistory({ busy: true, items: [], error: '' });
        api('history', { id: note.id })
          .then(result => { if (alive) setHistory({ busy: false, items: list(result.items), error: '' }); })
          .catch(error => { if (alive) setHistory({ busy: false, items: [], error: error?.message || '' }); });
        return () => { alive = false; };
      }, [note?.id, historyNonce]);
      const readVersion = async rev => {
        if (historyBusy) return;
        setHistoryBusy(true);
        const seq = ++versionSeq.current;
        const id = note.id;
        try {
          const result = await api('version', { id, rev });
          if (seq === versionSeq.current && noteRef.current === id) setVersion(result);
        }
        catch (error) { if (seq === versionSeq.current) setHistory({ ...history, error: error?.message || '' }); }
        finally { setHistoryBusy(false); }
      };
      const restoreVersion = async rev => {
        if (historyBusy) return;
        if (note.layer === 'curated') return;
        setHistoryBusy(true);
        const seq = ++versionSeq.current;
        const id = note.id;
        try {
          await api('revert', { id, rev, expectedRev: note.rev });
          // 只有仍停在同一个 note 上才刷新，否则会把用户已经切走的文章又拉回来。
          if (noteRef.current === id) { setVersion(null); setHistoryNonce((value) => value + 1); onReverted?.(); }
        }
        catch (error) { if (seq === versionSeq.current) setHistory({ ...history, error: error?.message || '' }); }
        finally { setHistoryBusy(false); }
      };
      // 更新于优先用库里最后一次保存（updatedAt），旧笔记没有就退回 TiddlyWiki 的 modified。
      const modified = stampDate(note?.updatedAt || note?.modified || note?.fields?.modified || note?.source?.modified);
      // 新增时间：新笔记写 fields.created，TiddlyWiki 导入的旧笔记在 fields['orig-created']。
      const created = stampDate(note?.fields?.created || note?.fields?.['orig-created'] || note?.source?.created);
      const asset = note?.attachment && BASE + '/asset/' + encodeURIComponent(note.id);
      const tags = list(note?.tags);
      const versions = list(history.items).length;
      const tagDiffText = diff => [...list(diff?.added).map(tag => '+' + tag), ...list(diff?.removed).map(tag => '−' + tag)].join(' ');
      return h('article', { className: 'dgw-sheet dgw-note-sheet', 'aria-busy': navigation.busy },
        h('div', { className: 'dgw-crumb' },
          onClose && button(closeLabel || t('backToList'), onClose),
          h('span', { className: 'dgw-spacer' }),
          note?.alternates?.length > 0 && h('div', { className: 'dgw-seg', role: 'group', 'aria-label': t('layer') },
            ['raw', 'curated'].map(name => button(name === 'raw' ? t('rawBadge') : t('curatedBadge'), () => {
              const other = note.alternates?.[0];
              if (note.layer === name || !other) return;
              openId(other.id, note.title);
            }, { key: name, 'aria-pressed': note.layer === name, disabled: note.layer === name || !note.alternates?.length })))),
        navigation.error && h('div', { className: 'dgw-sec-row' }, errorLine(navigation.error), button(t('retry'), retryNav)),
        !note ? (navigation.busy ? statusLine(t('loading')) : h('p', { className: 'dgw-idle' }, t('openNote'))) : h(ReactFragment, null,
          h('header', { className: 'dgw-sheet-head' },
            h('h2', { className: 'dgw-note-title', ref: headingRef, tabIndex: -1 }, note.title),
            (tags.length > 0 || note.layer === 'curated' || asset || created || modified) && h('div', { className: 'dgw-note-head-row' },
              (tags.length > 0 || note.layer === 'curated' || asset) && h('div', { className: 'dgw-chips-wrap', onMouseEnter: cancelHide, onMouseLeave: scheduleHide },
                h('div', { className: 'dgw-chips' },
                  // 原稿是默认形态，只有整理层需要标明来源。
                  note.layer === 'curated' && h('span', { className: 'dgw-tag' }, t('curatedBadge')),
                  tags.length > 0 && h('div', { className: 'dgw-note-tags', role: 'group', 'aria-label': t('tags') },
                    tags.map((tag, i) => h('button', { key: i, type: 'button', className: 'dgw-tagbtn', title: t('openTag', { tag }),
                      onMouseEnter: () => { cancelHide(); showTagPreview(tag); }, onFocus: () => { cancelHide(); showTagPreview(tag); },
                      onClick: () => onTag?.(tag) }, tag.includes('/') ? tag.split('/').join(' › ') : tag))),
                  asset && h('a', { className: 'dgw-small', href: asset, download: true }, t('asset'))),
                preview && h('div', { className: 'dgw-tag-pop', role: 'dialog', 'aria-label': t('tagPreview', { tag: preview.tag }), onMouseEnter: cancelHide, onMouseLeave: scheduleHide },
                  h('div', { className: 'dgw-tag-pop-head' }, h('span', null, `#${preview.tag}`), h('span', { className: 'dgw-muted dgw-small' }, preview.total ? `${preview.total} 篇` : '')),
                  preview.busy ? statusLine(t('loading'))
                    : !preview.items.length ? statusLine(t('noNotes'))
                      : h('ul', { className: 'dgw-tag-pop-list' }, preview.items.map(item => h('li', { key: item.id },
                        h('button', { type: 'button', className: 'dgw-tag-pop-link', onClick: () => openId(item.id, item.title) }, item.title)))),
                  h('button', { type: 'button', className: 'dgw-tag-pop-all', onClick: () => onTag?.(preview.tag) }, t('openTag', { tag: preview.tag })))),
              (created || modified) && h('div', { className: 'dgw-note-meta dgw-note-times' },
                created && h('span', null, t('createdAt', { date: displayDate(created) })),
                modified && h('span', null, t('modifiedAt', { date: displayDate(modified) }))))),
          note.text?.trim() ? h(DocumentBody, { text: note.text, format: note.format, openTitle, title: note.title }) : statusLine(t('noText')),

          h('section', { className: 'dgw-sec' },
            h('h3', null, t('backlinks')),
            backlinks.busy && !backlinks.value ? statusLine(t('loading')) : backlinks.error ? h('div', { className: 'dgw-sec-row' }, errorLine(backlinks.error), button(t('retry'), backlinks.retry))
              : list(backlinks.value?.items).length === 0 ? statusLine(t('noBacklinks'))
                : h('ul', { className: 'dgw-revs' }, list(backlinks.value.items).map(item => h('li', { key: item.id },
                  link(item.title, () => openId(item.id, item.title)),
                  noteWiki(item) && h('span', null, noteWiki(item)))))),
          // 版本历史默认收起：常看的是内容和引用，历史是查错时才用的。
          h('section', { className: 'dgw-sec dgw-sec-quiet' },
            h('button', { type: 'button', className: 'dgw-sec-toggle', 'aria-expanded': showHistory ? 'true' : 'false', onClick: () => setShowHistory(value => !value) },
              h('span', { className: 'dgw-caret', 'aria-hidden': 'true' }, showHistory ? '▾' : '▸'),
              h('span', null, t('history')),
              versions > 0 && h('span', { className: 'dgw-sec-count' }, String(versions))),
            showHistory && h(ReactFragment, null,
              history.error && h('div', { className: 'dgw-sec-row' }, errorLine(history.error), button(t('retry'), () => setHistoryNonce(value => value + 1))),
              history.busy ? statusLine(t('loading')) : !history.items.length ? statusLine(t('noHistory'))
                : h('ul', { className: 'dgw-revs' }, (allHistory ? history.items : history.items.slice(0, 12)).map(item => h('li', { key: `${item.rev}:${item.savedAt}` },
                  h('strong', null, `rev ${item.rev}`),
                  h('span', null, `${displayDate(item.savedAt)} · ${item.reason} · ${item.chars} 字${item.title !== note.title ? ` · 标题「${item.title}」` : ''}`),
                  item.sameBodyAsPrev && h('span', { className: 'dgw-tag' }, t('versionSameAsPrev', { rev: item.prevRev })),
                  item.tagDiff && h('span', { className: 'dgw-small dgw-muted' }, tagDiffText(item.tagDiff)),
                  h('span', { className: 'dgw-rev-actions' },
                    button(t('historyView'), () => readVersion(item.rev), { disabled: historyBusy }),
                    note.layer !== 'curated' && button(t('historyRestore'), () => restoreVersion(item.rev), { disabled: historyBusy })),
                  // 版本正文贴在被点的那一行下面：排到列表末尾时，用户根本看不出点的是哪一版。
                  version?.rev === item.rev && h('div', { className: 'dgw-version' },
                    h('p', { className: 'dgw-small dgw-muted' }, `rev ${version.rev} · ${displayDate(version.savedAt)}`),
                    list(version.tags).length > 0 && h('p', { className: 'dgw-small' }, `${t('versionTags')}：${list(version.tags).join(' · ')}`),
                    version.text === note.text && h('p', { className: 'dgw-small dgw-muted' }, t('versionSameAsCurrent')),
                    h(Rich, { text: version.text, openTitle, dialect: 'markdown' }))))),
              !allHistory && history.items.length > 12 && h('button', { type: 'button', className: 'dgw-rail-more dgw-sec-more', onClick: () => setAllHistory(true) }, `显示全部 ${history.items.length} 个版本`)))));
    }

    function Question({ t, question, setQuestion, result, busy, error, submit, openId, openTitle }) {
      const questionId = useId();
      const sources = list(result?.sources);
      return h('section', { className: 'dgw-sheet dgw-ask', 'aria-busy': busy },
        h('header', { className: 'dgw-sheet-head' },
          h('h2', { className: 'dgw-note-title' }, t('ask')),
          h('div', { className: 'dgw-note-meta' }, t('askHint'))),
        h('form', { className: 'dgw-ask-form', onSubmit: event => { event.preventDefault(); submit(); } },
          h('label', { htmlFor: questionId, className: 'dgw-ask-label' }, t('question')),
          h('textarea', { id: questionId, value: question, maxLength: 2000, rows: 4, placeholder: t('askPlaceholder'), onChange: event => setQuestion(event.target.value) }),
          h('div', { className: 'dgw-ask-actions' },
            busy && h('span', { className: 'dgw-meta' }, t('asking')),
            h('button', { type: 'submit', className: 'dgw-primary', disabled: busy || !question.trim() }, t('askSubmit')))),
        busy && h('progress', { className: 'dgw-progress', 'aria-label': t('asking') }),
        errorLine(error),
        result && h(ReactFragment, null,
          result.answer?.trim() ? h('div', { className: 'dgw-answer' }, h(Rich, { text: result.answer, openTitle })) : statusLine(t('noAnswer')),
          h('section', { className: 'dgw-sec' },
            h('h3', null, t('sources')),
            sources.length ? h('ol', { className: 'dgw-sources' }, sources.map((source, i) => h('li', { key: `${source.id}:${i}` },
              h('span', { className: 'dgw-src-n' }, String(i + 1)),
              h('div', { className: 'dgw-src-body' },
                source.id
                  ? link(source.title || source.id, () => openId(source.id, source.title || source.id), { className: 'dgw-src-title' })
                  : h('strong', null, source.title),
                source.wiki && h('span', { className: 'dgw-src-wiki' }, source.wiki),
                source.excerpt && h('p', { className: 'dgw-src-excerpt' }, source.excerpt)))))
              : statusLine(t('noSources')))));
    }

    // 主题整理流水线现在由 agent 工具（workbench_wiki_pipeline）驱动，页面不再提供队列 UI。
    function Home({ t, data, table, tags, filter, onFilter, openId }) {
      const searchId = useId();
      const [showAllTags, setShowAllTags] = useState(false);
      const [expandedTags, setExpandedTags] = useState([]);
      const [draft, setDraft] = useState(filter.query);
      useEffect(() => { setDraft(filter.query); }, [filter.query]);
      const counts = data.value?.counts ?? {};
      // 父标签即使没有任何笔记直接挂它，也要出现在导轨里：按子标签汇总一个虚拟父节点。
      const tagItems = [...list(tags.value?.items)];
      const tagNames = new Set(tagItems.map(item => item.name));
      for (const item of [...tagItems]) {
        if (!item.name.includes('/')) continue;
        const root = item.name.slice(0, item.name.indexOf('/'));
        if (tagNames.has(root)) continue;
        tagNames.add(root);
        tagItems.push({ name: root, count: tagItems.filter(x => x.name.startsWith(root + '/')).reduce((sum, x) => sum + x.count, 0) });
      }
      const items = list(table.value?.items);
      const total = table.value?.total || 0;
      const pinnedTags = PINNED_TAGS.map(name => tagItems.find(item => item.name === name)).filter(Boolean);
      // 层级标签：`父/子` 这种排在父标签后面，并缩进显示。
      const rootOf = name => name.includes('/') ? name.slice(0, name.indexOf('/')) : name;
      const grouped = [];
      const used = new Set();
      for (const item of tagItems) {
        if (used.has(item.name)) continue;
        const root = rootOf(item.name);
        if (root !== item.name) continue;
        grouped.push(item);
        used.add(item.name);
        for (const child of tagItems) {
          if (!used.has(child.name) && rootOf(child.name) === root) { grouped.push(child); used.add(child.name); }
        }
      }
      for (const item of tagItems) if (!used.has(item.name)) grouped.push(item);
      const otherTags = grouped.filter(item => !item.name.includes('/') && !PINNED_TAGS.includes(item.name));
      const railTags = showAllTags ? otherTags : otherTags.slice(0, 36);
      const pages = Math.max(1, Math.ceil(total / LIMIT));
      // 数据变少后 offset 可能越过末尾，落回最后一页（必须放在 total 之后，否则 TDZ）。
      useEffect(() => {
        if (total > 0 && filter.offset >= total) onFilter({ offset: Math.max(0, Math.floor((total - 1) / LIMIT) * LIMIT) });
      }, [total]);
      const patch = values => onFilter(values);
      const range = t('range', { from: total ? filter.offset + 1 : 0, to: Math.min(filter.offset + LIMIT, total), total });
      const updated = data.value?.updatedAt ? ` · ${t('updatedAt', { date: displayDate(data.value.updatedAt) })}` : '';

      // 层级标签：子标签默认收起，点父标签右侧列整族，点开子标签只看该子类。
      const tagGroup = (item, pinned) => {
        const kids = tagItems.filter(tag => tag.name.startsWith(item.name + '/'));
        const open = expandedTags.includes(item.name);
        const active = filter.tag === item.name;
        const childActive = filter.tag.startsWith(item.name + '/');
        const toggle = () => setExpandedTags(list => open ? list.filter(x => x !== item.name) : [...list, item.name]);
        return h(ReactFragment, { key: item.name },
          h('div', { className: 'dgw-rail-row', 'data-active': active || childActive ? 'true' : undefined },
            kids.length > 0
              ? h('button', { type: 'button', className: 'dgw-rail-caret', 'aria-expanded': open ? 'true' : 'false', 'aria-label': item.name, onClick: toggle }, open ? '▾' : '▸')
              : h('span', { className: 'dgw-rail-caret', 'aria-hidden': 'true' }),
            h('button', { type: 'button', className: pinned ? 'dgw-rail-tag dgw-rail-pin' : 'dgw-rail-tag', 'aria-pressed': active ? 'true' : undefined, onClick: () => patch({ tag: active ? '' : item.name, offset: 0 }) },
              h('span', null, item.name),
              h('em', null, item.count))),
          open && kids.map(kid => h('button', { key: kid.name, type: 'button', className: 'dgw-rail-tag dgw-rail-childrow', 'aria-pressed': filter.tag === kid.name ? 'true' : undefined, onClick: () => patch({ tag: filter.tag === kid.name ? '' : kid.name, offset: 0 }) },
            h('span', { className: 'dgw-rail-child' }, kid.name.slice(kid.name.indexOf('/') + 1)), h('em', null, kid.count))));
      };
      const rail = h('aside', { className: 'dgw-rail', 'aria-label': t('tagCloud') },
        h('div', { className: 'dgw-rail-head' }, h('span', null, t('tagCloud')), h('span', { className: 'dgw-count' }, tagItems.length || counts.tags || '')),
        h('div', { className: 'dgw-rail-list' },
          h('button', { type: 'button', className: 'dgw-rail-tag', 'aria-pressed': filter.tag ? undefined : 'true', onClick: () => patch({ tag: '', offset: 0 }) },
            h('span', null, t('homeAllNotes')), h('em', null, counts.raw ?? total)),
          pinnedTags.length > 0 && h('div', { className: 'dgw-rail-sec' }, t('pinnedTags')),
          pinnedTags.map(item => tagGroup(item, true)),
          otherTags.length > 0 && h('div', { className: 'dgw-rail-sec' }, t('allTagsOption')),
          railTags.map(item => tagGroup(item, false)),
          otherTags.length > 36 && h('button', { type: 'button', className: 'dgw-rail-tag dgw-rail-more', onClick: () => setShowAllTags(value => !value) },
            h('span', null, showAllTags ? t('tagCollapse') : t('tagMore', { count: otherTags.length }))),
          !tagItems.length && !tags.busy && h('p', { className: 'dgw-muted dgw-small' }, t('noTags'))));

      const toolbar = h('form', { className: 'dgw-toolbar', onSubmit: event => { event.preventDefault(); patch({ query: draft.trim(), offset: 0 }); } },
        h('input', { id: searchId, type: 'search', className: 'dgw-search', value: draft, placeholder: t('homeSearch'), 'aria-label': t('homeSearch'), onChange: event => setDraft(event.target.value) }),
        filter.tag && h('button', { type: 'button', className: 'dgw-tool', 'data-on': 'true', onClick: () => patch({ tag: '', offset: 0 }) }, `#${filter.tag} ×`),
        (filter.query || filter.tag) && h('button', { type: 'button', className: 'dgw-tool', onClick: () => { setDraft(''); patch({ query: '', tag: '', offset: 0 }); } }, t('homeClear')),
        h('span', { className: 'dgw-spacer' }),
        h('span', { className: 'dgw-meta' }, table.busy ? t('loading') : (table.pending ? t('refreshing') : '') + range + updated));

      const headRow = h('thead', null, h('tr', null,
        h('th', { className: 'c-title' }, t('colTitle')),
        h('th', { className: 'c-excerpt' }, t('colExcerpt')),
        h('th', { className: 'c-tags' }, t('colTags')),
        h('th', { className: 'c-time' }, t('colUpdated'))));
      const rowNodes = items.map(item => h('tr', { key: item.id, onClick: () => openId(item.id, item.title) },
        h('td', { className: 'c-title' },
          h('button', { type: 'button', className: 'dgw-rowtitle', onClick: event => { event.stopPropagation(); openId(item.id, item.title); } }, item.title)),
        h('td', { className: 'c-excerpt' }, item.excerpt || ''),
        h('td', { className: 'c-tags' }, list(item.tags).slice(0, 3).map(tag => h('span', { key: tag, className: 'dgw-tg' }, tag))),
        h('td', { className: 'c-time' }, stampShort(item.modified))));
      const body = table.error
        ? h('div', { className: 'dgw-empty' }, errorLine(table.error), restartHint(table.error), button(t('retry'), table.retry))
        : !items.length
          ? h('div', { className: 'dgw-empty' }, table.busy ? t('loading') : t('noNotes'))
          : h('table', { className: 'dgw-dense' }, headRow, h('tbody', null, rowNodes));

      const pager = h('div', { className: 'dgw-pager' },
        button(t('prev'), () => patch({ offset: Math.max(0, filter.offset - LIMIT) }), { disabled: table.pending || filter.offset === 0 }),
        h('span', { className: 'dgw-meta' }, `${Math.floor(filter.offset / LIMIT) + 1} / ${pages}`),
        button(t('next'), () => patch({ offset: filter.offset + LIMIT }), { disabled: table.pending || filter.offset + LIMIT >= total }));

      return h('div', { className: 'dgw-home' }, rail,
        h('div', { className: 'dgw-main' }, toolbar,
          data.error && h('div', { className: 'dgw-sec-row' }, errorLine(data.error)),
          tags.error && h('div', { className: 'dgw-sec-row' }, errorLine(tags.error), button(t('retry'), tags.retry)),
          h('div', { className: 'dgw-scroll', 'aria-busy': table.busy }, body),
          pager));
    }

    // 位置模型：nav 是一个位置栈，最后一个是当前页。
    // view: home | ask | browse | tag | note。返回 = 出栈，前进 = 入栈，不再有 tab/origin 互相牵制。
    // 右栏「笔记」页签：从会话里的 donggong-wiki: 链接打开，会话留在中间不动。
    function WikiNotePane(props) {
      const info = props.useTabInfo ? props.useTabInfo() : null;
      const navigation = info && info.tab ? info.tab.navigation : null;
      const params = (navigation && navigation.params) || {};
      const noteId = typeof params.id === 'string' ? params.id : '';
      const revision = navigation ? navigation.revision : 0;
      const [state, setState] = useState({ busy: true });
      useEffect(() => {
        if (!noteId) { setState({ error: zh.sGone }); return undefined; }
        const controller = new AbortController();
        setState(previous => (previous.note && previous.note.id === noteId ? previous : { busy: true }));
        api('get', { id: noteId }, controller.signal)
          .then(note => { if (!controller.signal.aborted) setState(note ? { note } : { error: zh.sGone }); })
          .catch(error => { if (!controller.signal.aborted) setState({ error: error?.message || zh.genericError }); });
        return () => controller.abort();
      }, [noteId, revision]);
      const note = state.note;
      return h('section', { className: 'dgw dgw-tabnote' },
        h('style', null, css + '.dgw-tabnote .dgw-content{flex:1}'),
        h('div', { className: 'dgw-content' },
          state.busy ? h('p', { className: 'dgw-idle' }, zh.loading)
            : state.error ? h('p', { className: 'dgw-idle', role: 'status' }, state.error)
            : h('article', { className: 'dgw-sheet' },
              h('header', { className: 'dgw-sheet-head' },
                h('h1', { className: 'dgw-note-title' }, note.title),
                h('div', { className: 'dgw-crumb' }, props.openInWiki ? h('button', { type: 'button', onClick: () => props.openInWiki(note.id, note.title) }, zh.openInWiki) : null)),
              // 正文已统一为 Markdown；右侧栏和主面板用同一套渲染，避免旧格式把 ## 当成有序列表。
                h(Rich, { text: note.text, openTitle: props.openTitle, dialect: 'markdown', currentTitle: note.title }))));
    }

    // 页签标题用链接的显示文字，拿不到就退回固定名。
    function WikiNoteTabTitle(props) {
      const info = props.useTabInfo ? props.useTabInfo() : null;
      const params = (info && info.tab && info.tab.navigation && info.tab.navigation.params) || {};
      const label = typeof params.title === 'string' && params.title.trim() ? params.title.trim() : zh.noteTab;
      return h('span', { title: label }, label);
    }
    function WikiPage({ t }) {
      const [nav, setNav] = useState([{ view: 'home' }]);
      const [notice, setNotice] = useState('');
      const [note, setNote] = useState(null);
      const [navigation, setNavigation] = useState({});
      const [reload, setReload] = useState(0);
      const [filter, setFilter] = useState({ query: '', tag: '', wiki: '', offset: 0 });
      const [homeFilter, setHomeFilter] = useState({ query: '', tag: '', offset: 0 });
      const [question, setQuestion] = useState('');
      const [answer, setAnswer] = useState(null);
      const [askError, setAskError] = useState('');
      const [asking, setAsking] = useState(false);
      const [perf, setPerf] = useState(null);
      const [deepTarget, setDeepTarget] = useState(null);
      const noteCache = useRef(new Map());
      const noteRequest = useRef(null);
      const seqRef = useRef(0);
      const headingRef = useRef(null);
      const gridRef = useRef(null);
      const contentRef = useRef(null);

      const loc = nav[nav.length - 1];
      const tab = loc.view === 'home' || loc.view === 'ask' ? loc.view : 'browse';
      const browsing = tab === 'browse';
      const noteId = loc.view === 'note' ? loc.id : null;

      const go = step => setNav(current => [...current, step]);
      const back = () => setNav(current => {
        if (current.length <= 1) return current;
        const next = current.slice(0, -1);
        const target = next[next.length - 1];
        // 返回标签页要把目录筛选切回该标签，否则标题和列表对不上。
        if (target.view === 'tag') setFilter(previous => ({ ...previous, tag: target.tag, query: '', offset: 0 }));
        return next;
      });
      const prev = nav.length > 1 ? nav[nav.length - 2] : null;

      const homeList = useRequest('list', { query: homeFilter.query.trim(), tag: homeFilter.tag, offset: homeFilter.offset, limit: LIMIT }, tab === 'home');
      const homeTags = useRequest('tags', { layer: 'raw' }, tab === 'home');
      const home = useRequest('home', {}, tab === 'home');
      const catalog = useRequest('list', { query: filter.query.trim(), tag: filter.tag, wiki: filter.wiki, offset: filter.offset, limit: LIMIT }, browsing);
      const backlinks = useRequest('backlinks', { id: noteId }, browsing && !!noteId);

      // 打开笔记完全由位置驱动：位置变了才取数，过期响应不许写回。
      useEffect(() => {
        if (!noteId) { setNote(null); setNavigation({}); return undefined; }
        const seq = seqRef.current + 1;
        seqRef.current = seq;
        noteRequest.current?.abort();
        const controller = new AbortController();
        noteRequest.current = controller;
        const cached = noteCache.current.get(noteId);
        if (cached) { setNote(cached); setNavigation({}); } else setNavigation({ busy: true });
        const startedAt = performance.now();
        api('get', { id: noteId }, controller.signal)
          .then(next => {
            if (seq !== seqRef.current || controller.signal.aborted) return;
            const net = performance.now() - startedAt;
            if (!next) { setNote(null); setNavigation({ error: t('sGone') }); return; }
            noteCache.current.set(noteId, next);
            setNote(next); setNavigation({});
            requestAnimationFrame(() => setPerf({ net, paint: performance.now() - startedAt - net }));
          })
          .catch(error => {
            if (seq !== seqRef.current || controller.signal.aborted) return;
            setNote(null); setNavigation({ error: error?.message || t('genericError') });
          })
          .finally(() => { if (noteRequest.current === controller) noteRequest.current = null; });
        return () => controller.abort();
      }, [noteId, reload]);

      useEffect(() => {
        if (contentRef.current) contentRef.current.scrollTop = 0;
        // 窄屏由外层网格滚动，返回首页时也要回到顶部。
        if (loc.view === 'home' && gridRef.current) gridRef.current.scrollTop = 0;
      }, [loc]);
      useEffect(() => { if (note && noteId) headingRef.current?.focus(); }, [note, noteId]);

      // 深链接：点会话里的 wiki 链接时，已挂载走订阅，没挂载走队列，落地都是「换成这篇笔记」。
      useEffect(() => {
        const off = subscribeDeep(setDeepTarget);
        const queued = deepLink.pending;
        if (queued) { deepLink.pending = null; setDeepTarget(queued); }
        return off;
      }, []);
      useEffect(() => {
        if (!deepTarget) return undefined;
        if (deepTarget.id) { setNotice(''); setNav([{ view: 'home' }, { view: 'note', id: deepTarget.id, title: '' }]); return undefined; }
        let cancelled = false;
        const seq = seqRef.current;
        const isCurrent = () => !cancelled && seq === seqRef.current;
        api('resolve', { title: deepTarget.title })
          .then(found => {
            if (!isCurrent()) return;
            if (!found?.id) { setNotice(t('sGone')); return; }
            setNav([{ view: 'home' }, { view: 'note', id: found.id, title: found.title }]);
          })
          .catch(error => { if (isCurrent()) setNotice(error?.message || t('genericError')); });
        return () => { cancelled = true; };
      }, [deepTarget]);

      const openNote = (id, title) => go({ view: 'note', id, title });
      const openTitle = async title => {
        const clean = String(title).split('#')[0];
        const seq = seqRef.current + 1;
        seqRef.current = seq;
        setNotice('');
        try {
          const found = await api('resolve', { title: clean });
          if (seq !== seqRef.current) return;
          if (!found?.id) { setNotice(t('sGone')); return; }
          go({ view: 'note', id: found.id, title: found.title });
        } catch (error) {
          if (seq === seqRef.current) setNotice(error?.message || t('genericError'));
        }
      };
      const openTag = tag => {
        setFilter(previous => ({ ...previous, tag, query: '', offset: 0 }));
        go({ view: 'tag', tag });
      };
      const selectTab = name => {
        seqRef.current += 1; // 不让尚未完成的标题跳转覆盖用户选择的页面。
        setDeepTarget(null);
        setNotice('');
        setNavigation({});
        setNote(null);
        setNav([{ view: name }]);
      };
      const ask = async () => {
        const text = question.trim();
        if (!text || asking) return;
        setAsking(true); setAskError(''); setAnswer(null);
        try { setAnswer(await api('ask', { question: text })); }
        catch (error) { setAskError(error?.message || t('genericError')); setAnswer(null); }
        finally { setAsking(false); }
      };

      const closeLabel = prev?.view === 'note' ? t('back') : prev?.view === 'home' ? t('backHome') : prev?.view === 'ask' ? t('backAsk') : prev?.view === 'tag' ? `返回标签「${prev.tag}」` : t('backToList');
      const canBack = nav.length > 1;

      const tabs = [
        { name: 'home', label: t('home') },
        { name: 'browse', label: t('browse') },
        { name: 'ask', label: t('ask') },
      ];

      return h('section', { className: 'dgw', lang: 'zh-CN' },
        h('style', null, css),
        h('header', { className: 'dgw-head' },
          h('h1', null, button(t('title'), () => selectTab('home'), {
            className: 'dgw-home-title', title: t('backHome'), 'aria-label': `${t('title')}：${t('backHome')}`,
          })),
          h('nav', { className: 'dgw-tabs', 'aria-label': t('section') }, tabs.map(item =>
            button(item.label, () => selectTab(item.name), { key: item.name, 'aria-pressed': tab === item.name })))),
        notice && h('div', { className: 'dgw-notice', role: 'status' }, notice, h('button', { type: 'button', className: 'dgw-tool', onClick: () => setNotice('') }, '知道了')),
        h('div', { className: 'dgw-grid', ref: gridRef, 'data-view': tab, 'data-note': browsing && loc.view === 'note' ? 'true' : 'false' },
          h('div', { className: 'dgw-content', ref: contentRef },
            tab === 'home' && h(Home, { t, data: home, table: homeList, tags: homeTags, filter: homeFilter, onFilter: next => setHomeFilter(previous => ({ ...previous, ...next, ...('offset' in next ? {} : { offset: 0 }) })), openId: openNote }),
            browsing && loc.view === 'note' && h(Article, { t, note: note && note.id === loc.id ? note : null, navigation, retryNav: () => setReload(value => value + 1), closeLabel, onClose: back, onTag: openTag, openId: openNote, openTitle, backlinks, headingRef, perf,
              onReverted: () => setReload(value => value + 1) }),
            browsing && loc.view === 'tag' && h(TagPage, { t, tag: loc.tag, data: catalog, openId: openNote, onClear: back }),
            browsing && loc.view === 'browse' && h('p', { className: 'dgw-idle' }, t('openNote')),
            tab === 'ask' && h(Question, { t, question, setQuestion, result: answer, busy: asking, error: askError, submit: ask, openId: openNote, openTitle })),
          browsing && h(Catalog, { t, data: catalog, filter, onFilter: next => setFilter(previous => ({ ...previous, ...next, ...('offset' in next ? {} : { offset: 0 }) })), note: loc.view === 'note' ? note : null, openId: openNote, refresh: catalog.retry })));
    }

    // 单组件渲染出错时不要整块白屏：兜住异常，把错误显示出来。
    class PageBoundary extends Component {
      constructor(props) { super(props); this.state = { error: null }; }
      static getDerivedStateFromError(error) { return { error }; }
      render() {
        if (this.state.error) {
          return h('div', { className: 'dgw dgw-crash' },
            h('p', null, 'Wiki 渲染出错，刷新页面重试；若仍报错请把下面这段发给管理员：'),
            h('pre', null, String(this.state.error?.stack || this.state.error?.message || this.state.error)));
        }
        return this.props.children;
      }
    }


    const ACTION_LABEL = { created: 'sProduced', updated: 'sProduced', appended: 'sProduced', renamed: 'sRenamed', restored: 'sRestored', read: 'sRead', searched: 'sSearched', deleted: 'sDeleted' };
    const SOURCE_LABEL = { wiki: 'sourceWiki', daily: 'sourceDaily', note: 'sourceNote' };
    const activityBucket = action => ['created', 'updated', 'appended', 'renamed', 'restored'].includes(action) ? 'created' : action;
    const canPreviewActivity = item => item.source === 'wiki' ? Boolean(item.id) : item.hasPreview === true;
    const blankPreview = () => ({ busy: false, error: '', value: null });
    function SessionActivity({ t, sessionId }) {
      const [state, setState] = useState({ busy: Boolean(sessionId), error: '', value: null });
      const [open, setOpen] = useState(null);
      const [filter, setFilter] = useState(null);
      const [source, setSource] = useState('all');
      const [preview, setPreview] = useState(blankPreview);
      const seqRef = useRef(0);
      const previewSeq = useRef(0);
      const load = async () => {
        if (!sessionId) return;
        const seq = ++seqRef.current;
        setState(previous => ({ ...previous, busy: true, error: '' }));
        try {
          const value = await activityApi('sessionActivity', { session: sessionId });
          if (seq === seqRef.current) setState({ busy: false, error: '', value });
        } catch (error) {
          if (seq === seqRef.current) setState(previous => ({ busy: false, error: error?.message || t('genericError'), value: previous.value }));
        }
      };
      useEffect(() => {
        if (!sessionId) return;
        void load();
        const timer = setInterval(() => { if (!document.hidden) void load(); }, 8000);
        return () => { clearInterval(timer); seqRef.current++; previewSeq.current++; };
      }, [sessionId]);
      const rowKey = item => [item.source, item.sessionId, item.eventId].join('|');
      const resetPreview = () => { setOpen(null); previewSeq.current++; setPreview(blankPreview()); };
      const show = async (item, key) => {
        if (open === key) { resetPreview(); return; }
        if (!canPreviewActivity(item)) return;
        const seq = ++previewSeq.current;
        setOpen(key);
        setPreview({ busy: true, error: '', value: null });
        try {
          const value = await activityApi('sessionActivityPreview', { session: sessionId, source: item.source, eventId: item.eventId });
          if (seq === previewSeq.current) setPreview({ busy: false, error: value ? '' : t('sGone'), value });
        } catch (error) {
          if (seq === previewSeq.current) setPreview({ busy: false, error: error?.message || t('sGone'), value: null });
        }
      };
      const value = state.value;
      const counts = value?.counts ?? {};
      const filtered = Boolean(filter || source !== 'all');
      const rows = list(value?.items).filter(item => (!filter || activityBucket(item.action) === filter) && (source === 'all' || item.source === source));
      const renderPreview = item => {
        if (preview.busy) return statusLine(t('loading'));
        if (preview.error) return errorLine(preview.error);
        const note = preview.value;
        if (!note) return null;
        return h('div', null, h('h3', null, note.title),
          note.text?.trim() ? h(Rich, { text: note.text, dialect: 'markdown', staticPreview: item.source !== 'wiki' }) : null,
          list(note.hits).length ? h(ReactFragment, null, h('p', { className: 'dgw-muted' }, t('sHits')),
            h('ul', { className: 'dgw-activity-hits' }, note.hits.map((hit, index) => h('li', { key: hit.id || index },
               h('strong', null, hit.title), hit.excerpt && h(Rich, { text: activityExcerpt(hit), dialect: 'markdown', staticPreview: true })))))
            : !note.text?.trim() && statusLine(t('noText')));
      };
      return h('section', { className: 'dgw dgw-session', lang: 'zh-CN' },
        h('style', null, css),
        h('header', { className: 'dgw-head' },
          h('div', { className: 'dgw-heading' }, h('h1', null, t('sessionTitle')), h('p', { className: 'dgw-muted dgw-small' }, t('sessionHint'))),
          h('div', { className: 'dgw-bar' }, button(t('sRefresh'), () => void load(), { disabled: state.busy }))),
        h('div', { className: 'dgw-content' }, h('div', { className: 'dgw-sheet' },
          errorLine(state.error),
          h('div', { className: 'dgw-stats' },
            [['created', 'sProduced', 'write'], ['read', 'sRead', 'read'], ['searched', 'sSearched', 'search'], ['deleted', 'sDeleted', 'delete']].map(([key, label, kind]) =>
              h('button', { key, type: 'button', className: 'dgw-stat', 'data-kind': kind, 'data-on': filter === key ? 'true' : undefined, 'aria-pressed': filter === key,
                onClick: () => { setFilter(filter === key ? null : key); resetPreview(); } }, h('b', null, String(counts[key] ?? 0)), h('span', null, t(label)))),
            h('span', { className: 'dgw-stat-note' }, t('sLocal'))),
          h('nav', { className: 'dgw-source-filter', 'aria-label': t('sourceFilter') }, ['all', ...Object.keys(SOURCE_LABEL)].map(key =>
            button(t(SOURCE_LABEL[key] ?? 'sourceAll'), () => { setSource(key); resetPreview(); }, { key, 'aria-pressed': source === key }))),
          state.busy && !rows.length && statusLine(t('loading')),
          !state.busy && value && !rows.length && statusLine(t(filtered ? 'sNoMatch' : 'sEmpty')),
          filtered && button(t('sClearFilter'), () => { setFilter(null); setSource('all'); resetPreview(); }, { className: 'dgw-rail-more dgw-stat-clear' }),
          rows.length > 0 && h('ul', { className: 'dgw-rows dgw-activity' }, rows.map(item => {
            const key = rowKey(item);
            const expanded = open === key;
            const cells = [
              h('span', { key: 'act', className: 'dgw-act' }, t(ACTION_LABEL[item.action] ?? 'sRead')),
              h('span', { key: 'source', className: 'dgw-activity-source' }, t(SOURCE_LABEL[item.source] ?? 'sourceWiki')),
              h('span', { key: 'title', className: 'dgw-pick-title', title: item.title }, item.title || item.id || '—'),
              h('span', { key: 'when', className: 'dgw-when' }, displayDate(item.at)),
            ];
            return h('li', { key }, canPreviewActivity(item)
              ? h('button', { type: 'button', className: 'dgw-pick', 'data-action': item.action, 'aria-expanded': expanded, onClick: () => void show(item, key) }, ...cells)
              : h('div', { className: 'dgw-pick dgw-pick-flat', 'data-action': item.action }, ...cells),
              expanded && h('div', { className: 'dgw-card' }, renderPreview(item)));
          })))));
    }

    return {
      install(ctx, openWorkbenchWiki) {
        ctx.effect(() => ctx.locale.register(NS, { zh, en: zh }), 'donggong-wiki: locale');
        const t = ctx.locale.bind(NS);
        // donggong-wiki: 链接浏览器没有原生处理器：拦下默认跳转，在右侧栏开一个「笔记」页签，会话留在中间。
        // 没有挂载会话（比如正停在 Wiki 主面板）时退回原来的整页切换。
        ctx.inject(['layout', 'sidebarRight', 'sidebarRightTabs', 'slots'], (scope) => {
          const showInPanel = (target) => {
            reachDeep(target);
            openWorkbenchWiki(scope.layout);
          };
          // 右栏只对「当前在看的会话」写入；同一个笔记用固定 key，重复点击只是把已有页签翻出来。
          const showInRightbar = (target, label) => {
            try {
              if (!scope.sidebarRight.mounted.getSnapshot()) return false;
              scope.sidebarRight.openContent(NOTE_TAB_ID, { id: target.id, title: label || '' }, { key: 'donggong-wiki:' + target.id });
              return true;
            } catch { return false; }
          };
          scope.effect(() => scope.sidebarRightTabs.register({
            id: NOTE_TAB_ID, kind: NOTE_TAB_ID, multiple: true, priority: 'extension', title: () => zh.noteTab,
          }), 'donggong-wiki: note tab type');
          scope.effect(() => scope.slots.inject('sidebar.right.pane.tab', () => scope.slots.register(
            { name: 'sidebar.right.pane.tab', key: NOTE_TAB_ID, locale: NS },
            props => h(WikiNotePane, {
              ...props,
              openInWiki: (id, title) => showInPanel({ id, title }),
              // 页签正文里的 [[双链]] 也回到右栏：按标题解析成 id 再开一个新页签。
              openTitle: (title) => {
                const clean = String(title || '').split('#')[0].trim();
                if (!clean) return;
                api('resolve', { title: clean })
                  .then(found => { if (found && found.id) showInRightbar({ id: found.id }, found.title); })
                  .catch(() => { /* 解析不到就什么也不做，宁可不动也别跳错页 */ });
              },
            }),
          )), 'donggong-wiki: note tab body');
          scope.effect(() => scope.slots.inject('sidebar.right.pane.tab.title', () => scope.slots.register(
            { name: 'sidebar.right.pane.tab.title', key: NOTE_TAB_ID, locale: NS },
            WikiNoteTabTitle,
          )), 'donggong-wiki: note tab title');
          scope.effect(() => {
            const onClick = (event) => {
              const anchor = event.target && event.target.closest ? event.target.closest('a[href]') : null;
              if (!anchor) return;
              const target = parseDeepLink(anchor.getAttribute('href'));
              if (!target) return;
              event.preventDefault();
              event.stopPropagation();
              const label = String(anchor.textContent || '').trim();
              if (target.id) { if (!showInRightbar(target, label)) showInPanel(target); return; }
              // 只有标题时先解析成 id：右栏页签按 id 取数，主面板可以直接按标题找。
              api('resolve', { title: target.title })
                .then(found => {
                  if (found && found.id) { if (!showInRightbar({ id: found.id }, found.title || label)) showInPanel({ id: found.id, title: found.title }); }
                  else showInPanel(target);
                })
                .catch(() => showInPanel(target));
            };
            document.addEventListener('click', onClick, true);
            return () => document.removeEventListener('click', onClick, true);
          }, 'donggong-wiki: deep links');
        });
        ctx.slots.inject('conversation.view', () => ctx.slots.register({ name: 'conversation.view', id: NS + '-session', order: 22, label: () => t('sessionTab'), locale: NS }, props => h(SessionActivity, { t, key: props?.sessionId, sessionId: props?.sessionId })));
        return { Page: () => h(PageBoundary, null, h(WikiPage, { t })) };
      },
    };
  },
});
