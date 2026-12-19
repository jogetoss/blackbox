package org.joget.marketplace.blackbox;

import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.atomic.AtomicLong;
import java.util.function.Consumer;
import java.util.function.LongSupplier;
import org.joget.commons.util.LogUtil;

/**
 * Logs a slow recording-start: the stack of the request thread when it is still running after {@link #STACK_AFTER_MS}
 * (one scheduled check per start, cancelled when the request ends; at most one stack per {@link #STACK_EVERY_MS}),
 * and one line with the time it took when it ends after {@link #SLOW_MS} or more. Frames are joined with " | ":
 * Joget's log turns line breaks into "_".
 */
final class StartWatchdog {

    static final long STACK_AFTER_MS = 5_000;
    static final long SLOW_MS = 5_000;
    static final long STACK_EVERY_MS = 60_000;
    static final int MAX_FRAMES = 60;

    interface Scheduler {
        ScheduledFuture<?> schedule(Runnable task, long delayMs);
    }

    static Scheduler scheduler = ServerCapture::schedule;
    static Consumer<String> log = (message) -> LogUtil.warn(StartWatchdog.class.getName(), message);
    static LongSupplier clock = System::currentTimeMillis;
    private static final AtomicLong LAST_STACK_AT = new AtomicLong(Long.MIN_VALUE / 2);

    private StartWatchdog() {
    }

    static Watch begin(String what, boolean on) {
        return new Watch(what, on);
    }

    static void resetForTest() {
        LAST_STACK_AT.set(Long.MIN_VALUE / 2);
    }

    static final class Watch implements AutoCloseable {
        private final String what;
        private final long startedAt = clock.getAsLong();
        private final boolean on;
        private final ScheduledFuture<?> check;

        private Watch(String what, boolean on) {
            this.what = what;
            Thread thread = Thread.currentThread();
            this.check = on ? scheduler.schedule(() -> logStack(thread), STACK_AFTER_MS) : null;
            this.on = on;
        }

        long elapsedMs() {
            return clock.getAsLong() - startedAt;
        }

        private void logStack(Thread thread) {
            long now = clock.getAsLong();
            long last = LAST_STACK_AT.get();
            if (now - last < STACK_EVERY_MS || !LAST_STACK_AT.compareAndSet(last, now)) {
                return;
            }
            log.accept(what + " still running after " + (now - startedAt) + " ms; thread " + thread.getName()
                    + " (" + thread.getState() + "):" + frames(thread.getStackTrace()));
        }

        @Override
        public void close() {
            if (!on) {
                return;
            }
            if (check != null) {
                check.cancel(false);
            }
            long took = elapsedMs();
            if (took >= SLOW_MS) {
                log.accept(what + " took " + took + " ms");
            }
        }
    }

    static String frames(StackTraceElement[] stack) {
        StringBuilder sb = new StringBuilder();
        int n = Math.min(stack.length, MAX_FRAMES);
        for (int i = 0; i < n; i++) {
            sb.append(" | at ").append(stack[i]);
        }
        if (stack.length > n) {
            sb.append(" | ... ").append(stack.length - n).append(" more");
        }
        return sb.toString();
    }
}
