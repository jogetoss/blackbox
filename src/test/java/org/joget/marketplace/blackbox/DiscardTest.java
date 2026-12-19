package org.joget.marketplace.blackbox;

import static org.junit.Assert.*;

import java.nio.file.Files;
import java.nio.file.Path;
import org.junit.Before;
import org.junit.Test;

public class DiscardTest {

    private static final String ID = "6f1c2b7e-3a4d-4e5f-8a9b-0c1d2e3f4a5b";
    private static final long DAY = 24L * 3600 * 1000;

    private Path root;
    private ServerCaptureStore store;

    @Before
    public void setUp() throws Exception {
        root = Files.createTempDirectory("bb-discard");
        store = new ServerCaptureStore(root.resolve("pending"));
    }

    @Test
    public void theOwnerDiscardsAndTheFolderIsGone() throws Exception {
        assertTrue(store.start(ID, "admin", 1024, DAY));
        assertTrue(Files.isDirectory(root.resolve("pending").resolve(ID)));
        assertTrue(store.discard(ID, "admin"));
        assertFalse(Files.exists(root.resolve("pending").resolve(ID)));
        assertFalse("nothing left to discard", store.discard(ID, "admin"));
    }

    @Test
    public void anotherUserCannotDiscard() throws Exception {
        assertTrue(store.start(ID, "admin", 1024, DAY));
        assertFalse(store.discard(ID, "cat"));
        assertTrue(Files.isDirectory(root.resolve("pending").resolve(ID)));
        assertFalse(store.readMeta(ID).has("stoppedAt"));
    }

    @Test
    public void aCaptureAttachedToARecordingIsKept() throws Exception {
        assertTrue(store.start(ID, "admin", 1024, DAY));
        Path rec = Files.createDirectories(root.resolve("rec1"));
        assertNotNull(store.attach(ID, "admin", rec.resolve("system-log.json"), false));
        assertFalse(store.discard(ID, "admin"));
        assertTrue(Files.isDirectory(root.resolve("pending").resolve(ID)));
    }

    @Test
    public void aDiscardedCaptureIsNeverAttached() throws Exception {
        assertTrue(store.start(ID, "admin", 1024, DAY));
        assertTrue(store.put(ID, "discarded", true));
        Path rec = Files.createDirectories(root.resolve("rec2"));
        assertNull(store.attach(ID, "admin", rec.resolve("system-log.json"), false));
    }

    @Test
    public void invalidIdsAreRefused() throws Exception {
        assertFalse(store.discard("../x", "admin"));
        assertFalse(store.discard("not-a-uuid", "admin"));
    }
}
