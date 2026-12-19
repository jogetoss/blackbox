package org.joget.marketplace.blackbox;

import static org.junit.Assert.*;

import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;
import org.junit.After;
import org.junit.Before;
import org.junit.Test;

public class StartWatchdogTest {

    private final List<String> logged = new ArrayList<>();
    private final List<Runnable> scheduled = new ArrayList<>();
    private final List<ScheduledFuture<?>> futures = new ArrayList<>();
    private long now = 1_000_000;
    private ScheduledExecutorService never;

    @Before
    public void fake() {
        never = Executors.newSingleThreadScheduledExecutor();
        StartWatchdog.resetForTest();
        StartWatchdog.clock = () -> now;
        StartWatchdog.log = logged::add;
        StartWatchdog.scheduler = (task, delayMs) -> {
            assertEquals(StartWatchdog.STACK_AFTER_MS, delayMs);
            scheduled.add(task);
            ScheduledFuture<?> f = never.schedule(() -> { }, 1, TimeUnit.DAYS);
            futures.add(f);
            return f;
        };
    }

    @After
    public void restore() {
        never.shutdownNow();
        StartWatchdog.clock = System::currentTimeMillis;
        StartWatchdog.scheduler = ServerCapture::schedule;
        StartWatchdog.resetForTest();
    }

    @Test
    public void quickStartLogsNothingAndCancelsItsCheck() {
        try (StartWatchdog.Watch w = StartWatchdog.begin("start A", true)) {
            now += 200;
        }
        assertEquals(1, scheduled.size());
        assertTrue(futures.get(0).isCancelled());
        assertTrue(logged.isEmpty());
    }

    @Test
    public void slowStartLogsTheStackOnceAndTheTimeItTook() {
        try (StartWatchdog.Watch w = StartWatchdog.begin("start B", true)) {
            now += 5_000;
            scheduled.get(0).run();
            now += 3_000;
        }
        assertEquals(2, logged.size());
        assertTrue(logged.get(0), logged.get(0).startsWith("start B still running after 5000 ms; thread "));
        assertTrue("the stack names this test", logged.get(0).contains("StartWatchdogTest.slowStartLogsTheStackOnceAndTheTimeItTook"));
        assertEquals("start B took 8000 ms", logged.get(1));
    }

    @Test
    public void atMostOneStackPerMinute() {
        StartWatchdog.Watch a = StartWatchdog.begin("start C", true);
        StartWatchdog.Watch b = StartWatchdog.begin("start D", true);
        now += 5_000;
        scheduled.get(0).run();
        scheduled.get(1).run();
        assertEquals(1, logged.size());
        now += StartWatchdog.STACK_EVERY_MS;
        StartWatchdog.Watch c = StartWatchdog.begin("start E", true);
        scheduled.get(2).run();
        assertEquals(2, logged.size());
        assertTrue(logged.get(1).startsWith("start E still running"));
        a.close();
        b.close();
        c.close();
    }

    @Test
    public void offSchedulesAndLogsNothing() {
        try (StartWatchdog.Watch w = StartWatchdog.begin("start F", false)) {
            now += 60_000;
        }
        assertTrue(scheduled.isEmpty());
        assertTrue(logged.isEmpty());
    }

    @Test
    public void noTimerStillLogsTheTimeItTook() {
        StartWatchdog.scheduler = (task, delayMs) -> null;
        try (StartWatchdog.Watch w = StartWatchdog.begin("start G", true)) {
            now += 6_000;
        }
        assertEquals(1, logged.size());
        assertEquals("start G took 6000 ms", logged.get(0));
    }

    @Test
    public void longStacksAreCut() {
        StackTraceElement[] stack = new StackTraceElement[StartWatchdog.MAX_FRAMES + 5];
        for (int i = 0; i < stack.length; i++) {
            stack[i] = new StackTraceElement("C", "m" + i, "C.java", i);
        }
        String out = StartWatchdog.frames(stack);
        assertTrue(out.contains("C.m0("));
        assertFalse(out.contains("C.m" + StartWatchdog.MAX_FRAMES + "("));
        assertTrue(out.endsWith("... 5 more"));
    }
}
