package org.joget.marketplace.blackbox;

import static org.junit.Assert.*;

import java.io.PrintWriter;
import java.io.StringWriter;
import java.lang.reflect.Proxy;
import java.util.HashMap;
import java.util.Map;
import javax.servlet.FilterChain;
import javax.servlet.http.HttpServletRequest;
import javax.servlet.http.HttpServletResponse;
import org.json.JSONObject;
import org.junit.Test;

public class ApiMethodsTest {

    private static HttpServletRequest req(String method, String uri) {
        return (HttpServletRequest) Proxy.newProxyInstance(ApiMethodsTest.class.getClassLoader(), new Class<?>[]{HttpServletRequest.class},
                (p, m, a) -> {
                    switch (m.getName()) {
                        case "getMethod": return method;
                        case "getRequestURI": return uri;
                        case "getContextPath": return "/jw";
                        case "getParameter": return "action".equals(a[0]) ? "me" : null;
                        default: return null;
                    }
                });
    }

    private static final class Res {
        int status = 200;
        final Map<String, String> headers = new HashMap<>();
        final StringWriter body = new StringWriter();
        final HttpServletResponse proxy = (HttpServletResponse) Proxy.newProxyInstance(ApiMethodsTest.class.getClassLoader(),
                new Class<?>[]{HttpServletResponse.class}, (p, m, a) -> {
                    switch (m.getName()) {
                        case "setStatus": status = (Integer) a[0]; return null;
                        case "setHeader": headers.put((String) a[0], (String) a[1]); return null;
                        case "getWriter": return new PrintWriter(body, true);
                        default: return null;
                    }
                });
    }

    @Test
    public void onlyGetAndPostPass() {
        assertTrue(BlackBoxApiFilter.allowedMethod("GET"));
        assertTrue(BlackBoxApiFilter.allowedMethod("POST"));
        for (String m : new String[]{"HEAD", "OPTIONS", "PUT", "DELETE", "PATCH", "TRACE", "CONNECT", "PROPFIND", "get", "post", "", null}) {
            assertFalse(String.valueOf(m), BlackBoxApiFilter.allowedMethod(m));
        }
    }

    @Test
    public void otherMethodsGet405BeforeThePlugin() throws Exception {
        for (String m : new String[]{"HEAD", "OPTIONS", "PUT", "DELETE", "get"}) {
            Res res = new Res();
            boolean[] passedOn = {false};
            FilterChain chain = (rq, rs) -> passedOn[0] = true;
            new BlackBoxApiFilter().doFilter(req(m, "/jw/api/blackbox"), res.proxy, chain);
            assertEquals(m, 405, res.status);
            assertEquals(m, "GET, POST", res.headers.get("Allow"));
            assertEquals(m, "no-store", res.headers.get("Cache-Control"));
            assertEquals(m, "405", new JSONObject(res.body.toString()).getJSONObject("error").getString("code"));
            assertFalse(m, passedOn[0]);
        }
    }

    @Test
    public void otherPathsAreLeftAlone() throws Exception {
        Res res = new Res();
        boolean[] passedOn = {false};
        new BlackBoxApiFilter().doFilter(req("PUT", "/jw/api/blackbox/other"), res.proxy, (rq, rs) -> passedOn[0] = true);
        assertTrue(passedOn[0]);
        assertEquals(200, res.status);
    }
}
