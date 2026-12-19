package org.joget.marketplace.blackbox;

import static org.junit.Assert.*;

import java.io.PrintWriter;
import java.io.StringWriter;
import java.lang.reflect.Proxy;
import java.util.HashMap;
import java.util.Map;
import javax.servlet.http.HttpServletRequest;
import javax.servlet.http.HttpServletResponse;
import org.json.JSONObject;
import org.junit.Test;

public class HelloTest {

    private static final String OFFICIAL = "chrome-extension://" + BlackBoxPlugin.OFFICIAL_EXTENSION_ID;

    private static HttpServletRequest req(String method, String origin) {
        return (HttpServletRequest) Proxy.newProxyInstance(HelloTest.class.getClassLoader(), new Class<?>[]{HttpServletRequest.class},
                (p, m, a) -> {
                    switch (m.getName()) {
                        case "getMethod": return method;
                        case "getParameter": return "action".equals(a[0]) ? "hello" : null;
                        case "getHeader": return "Origin".equals(a[0]) ? origin : null;
                        case "getSession": throw new AssertionError("hello must not touch the session");
                        case "getUserPrincipal": throw new AssertionError("hello must not look up the user");
                        default: return null;
                    }
                });
    }

    private static final class Res {
        int status = 200;
        String contentType;
        final Map<String, String> headers = new HashMap<>();
        final StringWriter body = new StringWriter();
        final HttpServletResponse proxy = (HttpServletResponse) Proxy.newProxyInstance(HelloTest.class.getClassLoader(),
                new Class<?>[]{HttpServletResponse.class}, (p, m, a) -> {
                    switch (m.getName()) {
                        case "setStatus": status = (Integer) a[0]; return null;
                        case "setContentType": contentType = (String) a[0]; return null;
                        case "setHeader": case "addHeader": headers.put((String) a[0], (String) a[1]); return null;
                        case "getWriter": return new PrintWriter(body, true);
                        default: return null;
                    }
                });
    }

    private static JSONObject hello(BlackBoxPlugin plugin, String method, String origin, Res res) throws Exception {
        plugin.handle(req(method, origin), res.proxy);
        assertEquals(200, res.status);
        assertEquals("application/json;charset=UTF-8", res.contentType);
        return new JSONObject(res.body.toString());
    }

    @Test
    public void getWithoutLoginOrOriginGivesTheFixedReply() throws Exception {
        Res res = new Res();
        JSONObject r = hello(new BlackBoxPlugin(), "GET", null, res);
        assertEquals("{\"service\":\"blackbox\",\"api\":1}", r.toString());
        assertEquals("no-store", res.headers.get("Cache-Control"));
        assertEquals("nosniff", res.headers.get("X-Content-Type-Options"));
        for (String h : res.headers.keySet()) {
            assertFalse("no CORS headers: " + h, h.toLowerCase().startsWith("access-control-"));
        }
    }

    @Test
    public void postFromTheOfficialExtensionIsAllowedByDefault() throws Exception {
        JSONObject r = hello(new BlackBoxPlugin(), "POST", OFFICIAL, new Res());
        assertEquals(3, r.length());
        assertEquals("blackbox", r.getString("service"));
        assertEquals(1, r.getInt("api"));
        assertTrue(r.getBoolean("extensionAllowed"));
    }

    @Test
    public void otherExtensionsAndWebPagesAreNotAllowed() throws Exception {
        assertFalse(hello(new BlackBoxPlugin(), "POST", "chrome-extension://abcdefghijklmnopabcdefghijklmnop", new Res())
                .getBoolean("extensionAllowed"));
        assertFalse(hello(new BlackBoxPlugin(), "POST", "https://evil.example", new Res()).getBoolean("extensionAllowed"));
    }

    @Test
    public void theAllowedExtensionsSettingCounts() throws Exception {
        BlackBoxPlugin plugin = new BlackBoxPlugin();
        plugin.setProperty("allowedExtensionIds", "aaa, bbb");
        assertTrue(hello(plugin, "POST", "chrome-extension://bbb", new Res()).getBoolean("extensionAllowed"));
        assertFalse(hello(plugin, "POST", OFFICIAL, new Res()).getBoolean("extensionAllowed"));
    }

    @Test
    public void helloIsNotAnUploadAction() {
        assertFalse(BlackBoxPlugin.UPLOAD_ACTIONS.contains("hello"));
    }
}
