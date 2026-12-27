// Share the current branch and its child conversations without switching terminal tabs.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { stripVTControlCharacters } from 'node:util';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { ExtensionAPI, ExtensionContext, SessionEntry } from '@earendil-works/pi-coding-agent';
import { names, type RemoteAgents } from './gondolin/subagents.ts';
import { baseName, foldable, runSummary } from './compact-tool-calls.ts';

/** `text` is visible. `body` is the text of a folded row, which JSON leaves out. */
type Item = { id: string; kind: string; text?: string; body?: () => string; name?: string; detail?: string; failed?: boolean; pending?: boolean; tab?: string; model?: string };
type Review = { id: string; text: string; decide: (allow: boolean) => void };
type Details = { id?: string; model?: string; agent?: string; failed?: boolean; diff?: string; shown?: number; total?: number };
type Action = { action: string; tab?: string; before?: string; open?: string[]; revision?: string; delta?: boolean; thinking?: boolean; steer?: boolean;
    text: string; id: string; allow: boolean; agent: 'pi' | 'agy' | 'claude'; model?: string };
const textOf = (content: string | {type:string; text?:string}[]) => typeof content === 'string' ? content :
    content.map(p => p.type === 'text' ? p.text : '').filter(Boolean).join('\n');
const clean = (text: string) => stripVTControlCharacters(text).replace(/(?![\n\t])[\p{Cc}\p{Bidi_Control}]/gu, '');
const oneLine = (text: string) => clean(text).replace(/\s+/g, ' ').trim().slice(0, 160);
const agentName = (agent?: string, ...rest: (string | undefined)[]) => [names[agent as keyof typeof names] ?? agent,...rest].filter(Boolean).join(' · ');
function clipped(text: string, limit: number) {
    return text.length <= limit ? text : `${text.slice(0,limit/2)}\n… ${text.length-limit} characters omitted …\n${text.slice(-limit/2)}`;
}

const shown = (text: string) => clipped(text, 48000);

/** Whether no run reaches past the start of this entry: it is a user's message or begins with text. */
const opens = (e: SessionEntry, thinking?: boolean) => e.type === 'message' && (e.message.role === 'user' || e.message.role === 'assistant' &&
    e.message.content.find(p => p.type === 'toolCall' || (p.type === 'text' ? p.text : thinking ? p.thinking : '').trim())?.type === 'text');

/** A page of the branch before `before`, starting at `from` or as far back as fits. `live` is whether the agent is still working. */
export function transcript(branch: SessionEntry[], partial?: AgentMessage,
    { before, from, thinking, live }: { before?: string; from?: string; thinking?: boolean; live?: boolean } = {}) {
    const results = new Map<string, Extract<AgentMessage,{role:'toolResult'}>>();
    const items: Item[] = [];
    let run: Item[] = [], at = 0;
    let speaker: string | undefined;
    function flush(live = false) {
        if (!run.length) return;
        const group = run, calls = run.filter(i => i.kind === 'tool');
        items.splice(at, 0, { id: run[0].id, kind: calls.length ? 'tool' : 'thinking',
            name: calls.length ? runSummary(calls.map(i => ({name:i.name!, failed:!!i.failed})), live) : 'Thinking',
            pending: calls.some(i => i.pending), failed: calls.some(i => i.failed), detail: live ? calls.at(-1)?.detail : undefined,
            body: () => clipped(group.map(i => `${i.name}${i.failed?' failed':''}  ${i.body!()}`).join('\n\n'), 24000) });
        run = [];
    }
    function add(item: Item) {
        if (item.kind === 'thinking' || (item.kind === 'tool' && foldable.has(item.name!))) {
            if (!run.length) at = items.length;
            run.push(item);
        } else { flush(); items.push(item); }
    }
    function message(id: string, m: AgentMessage) {
        if (m.role === 'toolResult') return;
        if (m.role === 'user') add({id, kind:'user', text:shown(textOf(m.content))});
        if (m.role !== 'assistant') return flush();
        for (const [index,p] of m.content.entries()) {
            const key = `${id}:${index}`;
            if (p.type === 'text' && p.text.trim()) {
                // Name the model only where it changes.
                add({id:key,kind:'text',text:shown(p.text),name:speaker && m.model !== speaker ? m.model : undefined});
                speaker = m.model;
            }
            if (p.type === 'thinking' && thinking && p.thinking.trim()) add({id:key,kind:'thinking',name:'Thinking',detail:oneLine(p.thinking),body:() => p.thinking});
            if (p.type !== 'toolCall') continue;
            const name = baseName(p.name), a = p.arguments, result = results.get(p.id);
            const d = result?.details as Details | undefined;
            const output = () => clean(result ? textOf(result.content) : '');
            const call = clean(String(a.command ?? a.pattern ?? a.path ?? a.file_path ?? a.task ?? JSON.stringify(a)));
            const row: Item = {id:p.id || key,kind:'tool',name,detail:oneLine(String(a.description ?? call)),failed:result?.isError,
                pending:!result, body:() => `${clipped(call,4000)}\n\n${clipped(output(),8000)}`.trim()};
            if (name === 'subagent') {
                const {agent,id,model} = {...a as Details,...d};
                row.kind='agent'; row.tab=d?.id;
                row.name=agentName(agent,id,model,a.write?'Write':'Read only');
                row.detail=oneLine(call); row.body=() => shown(call+'\n\n'+output());
            } else if (name === 'subagent_models') {
                row.name=`Models · ${a.agent}`; row.detail=d?.total !== undefined ? `${d.shown} of ${d.total} · ${a.search ?? ''}` : String(a.search ?? ''); row.body=() => output() || call;
            } else if (typeof d?.diff === 'string' && d.diff) {
                const diff=clean(d.diff);
                row.kind='diff'; row.body=() => shown(diff); row.name=`Edit +${diff.match(/^\+/gm)?.length ?? 0} −${diff.match(/^-/gm)?.length ?? 0}`;
            }
            add(row);
        }
        // As in the TUI, a run goes on after a failed request.
        if (m.stopReason === 'error' || m.stopReason === 'aborted') items.push({id:id+':end',kind:'notice',name:m.stopReason==='error'?'Error':'Stopped',failed:m.stopReason==='error',detail:oneLine(m.errorMessage ?? ''),body:() => m.errorMessage || 'Generation stopped'});
    }
    const end = before ? branch.findIndex(e => e.id === before) : branch.length;
    if (end < 0) throw Error('History changed');
    let start = from ? branch.findIndex(e => e.id === from) : -1;
    if (start < 0) {
        start = end;
        // A page never starts inside a run, which would miscount it.
        for (let room = 60000; start && (room > 0 || !opens(branch[start], thinking));) {
            const e = branch[--start];
            room -= 300 + (e.type === 'message' && (e.message.role === 'user' || e.message.role === 'assistant') ? shown(textOf(e.message.content)).length : 0);
        }
    }
    const page = branch.slice(start, end);
    for (const e of page) if (e.type === 'message' && e.message.role === 'toolResult') results.set(e.message.toolCallId, e.message);
    for (const e of page) {
        if (e.type === 'message') message(e.id,e.message);
        if (e.type === 'custom_message' && e.display && e.customType === 'subagent') {
            const d=e.details as Details | undefined;
            const text=clean(textOf(e.content));
            // The task comes first, then the answer.
            add({id:e.id,kind:'agent',tab:d?.id,name:agentName(d?.agent,d?.id,d?.model,d?.failed?'Failed':'Result'),failed:d?.failed,detail:oneLine(text.slice(text.indexOf('\n\n')+1)),body:() => shown(text)});
        }
    }
    if (!before && partial) message('partial',partial);
    flush(live);
    return {items, from:page[0]?.id, before:start ? page[0].id : undefined};
}

/** The start of the last answer, for a notification. */
function preview(messages: AgentMessage[]) {
    const last = messages.at(-1);
    return last?.role === 'assistant' ? oneLine(last.errorMessage || textOf(last.content as {type:string; text?:string}[])) : undefined;
}

/** Resend only what follows the unchanged start of the page. */
export function changes(previous: Item[], items: Item[]) {
    const same = items.findIndex((item, i) => JSON.stringify(item) !== JSON.stringify(previous[i]));
    const keep = same < 0 ? items.length : same;
    return { keep, items: items.slice(keep) };
}

export default function(pi: ExtensionAPI) {
    let active: AbortController | undefined, partial: AgentMessage | undefined, review: Review | undefined;
    pi.events.on('slop:review', data => { review = data as Review; });
    pi.events.on('slop:review-end', id => { if (review?.id === id) review = undefined; });
    pi.on('message_update', e => { partial = e.message; });
    pi.on('message_end', () => { partial = undefined; });
    function off() { active?.abort(); active = undefined; }
    pi.on('session_shutdown', off);

    async function share(ctx: ExtensionContext, signal: AbortSignal, url: string, token: string) {
        let agents: RemoteAgents | undefined;
        pi.events.emit('slop:agents', (value:RemoteAgents) => { agents=value; });
        let previous: { revision: string; from?: string; items: Item[] } | undefined;
        let first = '';
        function about() {
            if (!first) for (const e of ctx.sessionManager.getBranch()) if (e.type==='message' && e.message.role==='user') {
                first=oneLine(textOf(e.message.content)); break;
            }
            return { name: pi.getSessionName() || first || basename(ctx.cwd), cwd: ctx.cwd.replace(homedir(),'~') };
        }
        async function answer(a: Action) {
            const tab=a.tab || 'main';
            if (a.action==='open' && agents) return {tab:await agents.open(a.agent,a.model)};
            if (a.action==='close' && agents) { await agents.close(tab); return {}; }
            const tabs=agents?.list() ?? [];
            const current=tabs.find(t => t.id===tab);
            if (tab!=='main' && !current) {
                if (a.action==='snapshot') return {closed:true};
                throw Error('Conversation ended');
            }
            const child=current ? agents!.get(tab) : undefined;
            const manager=child?.sessionManager ?? ctx.sessionManager;
            const stream=child ? child.state.streamingMessage ?? undefined : partial;
            if (a.action === 'snapshot' || a.action==='status') {
                const live=current?.busy ?? !ctx.isIdle();
                const revision=stream ? undefined : `${tab}:${manager.getLeafId()}:${live}:${!!a.thinking}:${a.open}`;
                const info={...about(),tabs,busy:live,model:current?.model ?? ctx.model?.id,level:child?.thinkingLevel ?? ctx.thinkingLevel,
                    review:review && {id:review.id,text:a.action==='status'?undefined:review.text},revision};
                if (a.action==='status') {
                    const messages=manager.getBranch().flatMap(e => e.type==='message' ? [e.message] : []);
                    const last=messages.at(-1);
                    return {...info,failed:last?.role==='assistant' && last.stopReason==='error',preview:preview(messages),tabs:tabs.map(t => ({...t,preview:t.busy ? undefined : preview(agents!.get(t.id).messages)}))};
                }
                if (!a.before && revision && a.revision===revision) return info;
                const base = a.delta && !a.before && previous?.revision === a.revision ? previous : undefined;
                const page = transcript(manager.getBranch(),stream,{before:a.before,from:base?.from,thinking:a.thinking,live:live && !a.before});
                // Most of a transcript is folded, so the phone names the rows that it has open.
                const items = page.items.map(i => i.body && (a.open?.includes(i.id) ?? true) ? {...i,text:i.body()} : i);
                if (!a.delta || a.before) return {...info,before:page.before,items};
                previous = {revision: revision ?? randomUUID(), from: page.from, items};
                return {...info,revision:previous.revision,before:page.before,...changes(base?.items ?? [],items)};
            }
            if (a.action === 'stop') { if (child) agents!.stop(tab); else ctx.abort(); }
            else if (a.action === 'send') {
                if (typeof a.text!=='string' || !a.text.trim()) throw Error('Empty message');
                const deliverAs=a.steer?'steer':'followUp';
                if (child) {
                    if (current?.busy) throw Error('Conversation busy');
                    void child.prompt(a.text,{expandPromptTemplates:false,source:'extension'}).catch(error=>ctx.ui.notify(String(error),'error'));
                } else pi.sendUserMessage(a.text,{deliverAs});
            } else if (a.action === 'review') {
                if (!review || a.id !== review.id) throw Error('Review has ended');
                const { decide } = review;
                review = undefined;
                decide(a.allow === true);
            } else throw Error('Invalid action');
            return {};
        }
        async function post(path: string, data: unknown, abort: AbortSignal) {
            const res = await fetch(`${url}/${path}`, { method: 'POST', redirect: 'error', signal: abort,
                headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
            if (!res.ok) throw Error('HTTP ' + res.status);
            return res;
        }
        while (!signal.aborted) {
            // The relay sends something every 5 seconds; silence means the connection died.
            const silence = new AbortController();
            const watchdog = setTimeout(() => silence.abort(), 20000);
            const connection = AbortSignal.any([signal, silence.signal]);
            try {
                let sent = about();
                const res = await post('live', sent, connection);
                ctx.ui.setStatus('slop', ctx.ui.theme.fg('dim', 'Slop: shared'));
                let buffer = '';
                for await (const chunk of res.body!.pipeThrough(new TextDecoderStream())) {
                    watchdog.refresh();
                    const info = about();
                    if (info.name !== sent.name) {
                        await (await post('title', info, connection)).text();
                        sent = info;
                    }
                    const frames = (buffer + chunk).split('\n\n');
                    buffer = frames.pop()!;
                    for (const frame of frames) {
                        if (!frame.startsWith('data: ')) continue;
                        const { key, action } = JSON.parse(frame.slice(6));
                        signal.throwIfAborted();
                        let result;
                        try { result = await answer(action); } catch (e) { result = { error: String(e) }; }
                        await (await post(key, result, connection)).text();
                    }
                }
                throw Error('Connection closed');
            } catch (e) {
                if (signal.aborted) return;
                ctx.ui.setStatus('slop', `Slop: reconnecting (${e})`);
            } finally {
                clearTimeout(watchdog);
                silence.abort();
            }
            await sleep(2000);
        }
    }

    pi.registerCommand('remote-control', { description: 'Share this session with Slop (/remote-control off to stop)', handler: async (args, ctx) => {
        if (args.trim() === 'off') { off(); ctx.ui.setStatus('slop', undefined); return; }
        if (active) return;
        const config = (name: string) => readFileSync(`${homedir()}/.config/slop/${name}`, 'utf8').trim();
        const url = `${config('endpoint')}/pi/${randomUUID()}`, token = config('pi.token');
        active = new AbortController();
        ctx.ui.setStatus('slop', 'Slop: connecting');
        void share(ctx, active.signal, url, token);
    }});
}
