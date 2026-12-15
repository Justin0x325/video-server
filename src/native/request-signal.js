// SPDX-License-Identifier: GPL-3.0-only
// Request-local cancellation: never abort a caller's or another consumer's signal.
const { AsyncLocalStorage } = require('node:async_hooks');
const contexts = new AsyncLocalStorage();
const RATE_LIMITED = 'UPSTREAM_RATE_LIMITED';

function withRequestContext(fields, operation) {
    return contexts.run({ ...fields, waited: 0, waiting: 0, pausedAt: 0, timers: new Set() }, operation);
}

function requestContext() { return contexts.getStore(); }

function rememberUpstreamDeferral(error) {
    const context = requestContext();
    if (error?.code === RATE_LIMITED && context && (!context.deferred || error.retryAt > context.deferred.retryAt)) context.deferred = error;
}

async function managedRequestOperation(fields, operation) {
    return withRequestContext(fields, async () => {
        try {
            throwIfAborted(fields.signal);
            const result = await operation();
            throwIfAborted(fields.signal);
            const deferred = requestContext().deferred;
            if (deferred && (result?.success === false || result?.url === null || result?.complete === false ||
                ['error', 'partial'].includes(result?.status))) throw deferred;
            return result;
        } catch (error) {
            throwIfAborted(fields.signal);
            if (error?.code === 'ERR_CANCELED') throw error;
            throw requestContext().deferred || error;
        }
    });
}

function sharedRequestOperation(signal, operation, onWait) {
    const { batchId, taskId, route, queue, operation: kind } = requestContext() || {};
    return managedRequestOperation({ batchId, taskId, route, queue, operation: kind, signal, onWait }, operation);
}

async function joinSharedRequest(pending, key, load) {
    const caller = requestContext();
    const signal = caller?.signal;
    throwIfAborted(signal);
    let entry = pending.get(key);
    if (!entry) {
        const controller = new AbortController();
        entry = { controller, consumers: 0, waiting: false, clockListeners: new Set() };
        const onWait = waiting => {
            entry.waiting = waiting;
            for (const listener of entry.clockListeners) listener(waiting);
        };
        entry.promise = Promise.resolve().then(() => sharedRequestOperation(controller.signal, () => load(controller.signal), onWait))
            .finally(() => { if (pending.get(key) === entry) pending.delete(key); });
        pending.set(key, entry);
    }
    entry.consumers++;
    let resume;
    const mirrorWait = waiting => {
        if (waiting) resume = pauseRequestClock(caller);
        else {
            resume?.();
            resume = undefined;
        }
    };
    if (caller) {
        entry.clockListeners.add(mirrorWait);
        if (entry.waiting) mirrorWait(true);
    }
    try { return await withAbort(entry.promise, signal); }
    catch (error) {
        rememberUpstreamDeferral(error);
        throw error;
    } finally {
        entry.clockListeners.delete(mirrorWait);
        mirrorWait(false);
        entry.consumers--;
        if (entry.consumers === 0 && pending.get(key) === entry) {
            pending.delete(key);
            entry.controller.abort();
        }
    }
}

function clockTime(context) {
    return context ? (context.waiting ? context.pausedAt : Date.now()) - context.waited : Date.now();
}

function requestTime() { return clockTime(requestContext()); }

function pauseRequestClock(context = requestContext()) {
    if (!context) return () => {};
    if (context.waiting++ === 0) {
        context.pausedAt = Date.now();
        for (const timer of context.timers) timer.pause();
        context.onWait?.(true);
    }
    return () => {
        if (--context.waiting === 0) {
            context.waited += Date.now() - context.pausedAt;
            for (const timer of context.timers) timer.resume();
            context.onWait?.(false);
        }
    };
}

function requestTimeout(callback, timeout) {
    const context = requestContext();
    const at = clockTime(context) + timeout;
    let timer;
    const entry = {
        pause() { clearTimeout(timer); },
        resume() {
            timer = setTimeout(() => {
                context?.timers.delete(entry);
                callback();
            }, Math.max(0, at - clockTime(context)));
            timer.unref?.();
        },
    };
    context?.timers.add(entry);
    if (!context?.waiting) entry.resume();
    return () => { context?.timers.delete(entry); entry.pause(); };
}

function requestTimeoutSignal(timeout) {
    return boundedSignal(undefined, timeout).signal;
}

function abortError(signal) {
    const timeout = signal?.reason?.name === 'TimeoutError';
    return Object.assign(new Error(timeout ? 'App 片源请求超时' : '已取消 App 片源请求'), {
        code: timeout ? 'ETIMEDOUT' : 'ERR_CANCELED',
    });
}

function throwIfAborted(signal) {
    if (signal?.aborted) throw abortError(signal);
}

function boundedSignal(parent, timeout) {
    const controller = new AbortController();
    const timeoutReason = () => Object.assign(new Error('App 片源请求超时'), { name: 'TimeoutError' });
    const abort = () => controller.abort(parent?.reason?.name === 'TimeoutError' ? timeoutReason() : undefined);
    let timer;
    if (parent?.aborted) abort();
    else {
        parent?.addEventListener('abort', abort, { once: true });
        timer = requestTimeout(() => controller.abort(timeoutReason()), timeout);
    }
    return { signal: controller.signal, dispose() {
        timer?.();
        parent?.removeEventListener('abort', abort);
    } };
}

// Fixed transport codes only; never retain axios config/cause, response or identity.
function networkFailure(code) {
    if (['ENOTFOUND', 'EAI_AGAIN'].includes(code)) return 'DNS';
    if (['ECONNRESET', 'ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'EPIPE', 'ECONNABORTED'].includes(code)) return 'CONNECTION';
    if (['CERT_HAS_EXPIRED', 'CERT_NOT_YET_VALID', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN',
        'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'UNABLE_TO_GET_ISSUER_CERT', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
        'ERR_TLS_CERT_ALTNAME_INVALID', 'ERR_TLS_CERT_SIGNATURE_ALGORITHM_UNSUPPORTED',
        'ERR_SSL_WRONG_VERSION_NUMBER', 'EPROTO'].includes(code)) return 'TLS';
    return undefined;
}

function withAbort(promise, signal) {
    if (!signal) return promise;
    throwIfAborted(signal);
    return new Promise((resolve, reject) => {
        const abort = () => {
            cleanup();
            reject(abortError(signal));
        };
        const cleanup = () => signal.removeEventListener('abort', abort);
        signal.addEventListener('abort', abort, { once: true });
        Promise.resolve(promise).then(value => { cleanup(); resolve(value); }, error => { cleanup(); reject(error); });
        if (signal.aborted) abort();
    });
}

function createAbortController() {
    return new AbortController();
}

module.exports = { abortError, throwIfAborted, boundedSignal, networkFailure, withAbort, createAbortController,
    withRequestContext, requestContext, requestTime, pauseRequestClock, requestTimeout, requestTimeoutSignal,
    managedRequestOperation, sharedRequestOperation, joinSharedRequest, rememberUpstreamDeferral, RATE_LIMITED };
