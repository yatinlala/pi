import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';

type Item = { id: string; kind: 'user' | 'text' | 'thinking' | 'tool'; text: string; name?: string; detail?: string; failed?: boolean };
type Review = { id: string; text: string; decide: (allow: boolean) => void };

const textOf = (content: any): string => typeof content === 'string' ? content :
    content.map((p: any) => p.type === 'text' ? p.text : '').filter(Boolean).join('\n');
const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim().slice(0, 120);
const tilde = (path: string) => path.replace(homedir(), '~');

/** One message as the phone shows it. A tool's result is folded into its call. */
function items(id: string, m: any, results: Map<string, any>): Item[] {
    if (m.role === 'user') return [{ id, kind: 'user' as const, text: textOf(m.content) }].filter(i => i.text.trim());
    if (m.role !== 'assistant') return [];
    return m.content.flatMap((p: any, i: number): Item[] => {
        const key = `${id}:${i}`;
        if (p.type === 'text' && p.text.trim()) return [{ id: key, kind: 'text', text: p.text }];
        if (p.type === 'thinking' && p.thinking.trim())
            return [{ id: key, kind: 'thinking', name: 'Thinking', detail: oneLine(p.thinking.replaceAll('*', '')), text: p.thinking }];
        if (p.type !== 'toolCall') return [];
        const a = p.arguments, result = results.get(p.id);
        const call = String(a.command ?? a.path ?? JSON.stringify(a)).slice(0, 4000);
        return [{ id: p.id, kind: 'tool', name: p.name, detail: oneLine(a.description ?? call), failed: result?.isError,
            text: result ? `${call}\n\n${textOf(result.content).slice(-2000)}`.trim() : call }];
    });
}

export default function(pi: ExtensionAPI) {
    let active: AbortController | undefined, partial: any, review: Review | undefined;
    pi.events.on('slop:review', data => { if (active) review = data as Review; });
    pi.events.on('slop:review-end', id => { if (review?.id === id) review = undefined; });
    pi.on('message_update', e => { partial = e.message; });
    pi.on('message_end', () => { partial = undefined; });
    function off() { active?.abort(); active = review = undefined; }
    pi.on('session_shutdown', off);

    async function share(ctx: ExtensionContext, signal: AbortSignal, url: string, token: string) {
        const messages = () => ctx.sessionManager.getBranch().flatMap(e => e.type === 'message' ? [{ id: e.id, m: e.message as any }] : []);
        function about() {
            const first = messages().find(({ m }) => m.role === 'user')?.m;
            return { name: pi.getSessionName() || oneLine(first ? textOf(first.content) : '') || basename(ctx.cwd), cwd: tilde(ctx.cwd) };
        }
        function snapshot() {
            const all = messages();
            const results = new Map(all.filter(({ m }) => m.role === 'toolResult').map(({ m }) => [m.toolCallId, m]));
            if (partial) all.push({ id: 'partial', m: partial });
            let room = 60_000; // Recent messages only.
            const recent = all.slice(-200).flatMap(({ id, m }) => items(id, m, results)).reverse()
                .filter(i => (room -= i.text.length + 200) > 0).reverse();
            return { ...about(), busy: !ctx.isIdle(), items: recent, review: review && { id: review.id, text: review.text } };
        }
        function answer(a: any) {
            if (a.action === 'snapshot') return snapshot();
            if (a.action === 'stop') ctx.abort();
            else if (a.action === 'send') pi.sendUserMessage(a.text, { deliverAs: 'followUp' });
            else if (a.action === 'review') {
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
                const res = await post('live', about(), connection);
                ctx.ui.setStatus('slop', ctx.ui.theme.fg('dim', 'Slop: shared'));
                let buffer = '';
                for await (const chunk of res.body!.pipeThrough(new TextDecoderStream())) {
                    watchdog.refresh();
                    const frames = (buffer + chunk).split('\n\n');
                    buffer = frames.pop()!;
                    for (const frame of frames) {
                        if (!frame.startsWith('data: ')) continue;
                        const { key, action } = JSON.parse(frame.slice(6));
                        signal.throwIfAborted();
                        let result;
                        try { result = answer(action); } catch (e) { result = { error: String(e) }; }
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
