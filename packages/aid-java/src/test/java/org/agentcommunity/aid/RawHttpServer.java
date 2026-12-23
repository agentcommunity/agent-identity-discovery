package org.agentcommunity.aid;

import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.function.Function;

/**
 * Minimal HTTP/1.1 server for tests that must control every response header.
 *
 * <p>The JDK {@code com.sun.net.httpserver.HttpServer} replaces a handler-set {@code Date} header
 * with its own clock when it sends the response, so it cannot serve a deliberately signed or stale
 * {@code Date}. This server writes exactly the headers the handler returns, plus {@code
 * Content-Length: 0} and {@code Connection: close}.
 *
 * <p>It reads the whole request head before answering, serves each connection on its own thread
 * (never the test thread), accepts any number of connections, turns a handler exception into a 500
 * instead of hanging the client, and releases the port and its threads on {@link #close()}.
 */
final class RawHttpServer implements AutoCloseable {

  /** Request line and headers; header names are lower-cased, repeated headers keep the last value. */
  record Request(String method, String path, Map<String, String> headers) {}

  /** Status and the exact headers to send. {@code Content-Length} and {@code Connection} are added. */
  record Response(int status, Map<String, String> headers) {}

  private static final int MAX_HEAD_BYTES = 64 * 1024;
  private static final int READ_TIMEOUT_MS = 10_000;

  private final ServerSocket serverSocket;
  private final Function<Request, Response> handler;
  private final ExecutorService workers;
  private final Set<Socket> open = ConcurrentHashMap.newKeySet();
  private final Thread acceptor;
  private final List<Throwable> failures = new CopyOnWriteArrayList<>();
  private volatile boolean closed;

  private RawHttpServer(ServerSocket serverSocket, Function<Request, Response> handler) {
    this.serverSocket = serverSocket;
    this.handler = handler;
    this.workers =
        Executors.newCachedThreadPool(
            r -> {
              Thread t = new Thread(r, "raw-http-worker");
              t.setDaemon(true);
              return t;
            });
    this.acceptor = new Thread(this::acceptLoop, "raw-http-acceptor");
    this.acceptor.setDaemon(true);
  }

  static RawHttpServer start(Function<Request, Response> handler) throws IOException {
    ServerSocket socket = new ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"));
    RawHttpServer server = new RawHttpServer(socket, handler);
    server.acceptor.start();
    return server;
  }

  /** Exceptions thrown by the handler so far; each one was also answered with a 500 and printed. */
  List<Throwable> handlerFailures() {
    return failures;
  }

  int port() {
    return serverSocket.getLocalPort();
  }

  private void acceptLoop() {
    while (!closed) {
      Socket client;
      try {
        client = serverSocket.accept();
      } catch (IOException e) {
        return; // closed, or the listener failed: nothing more to accept
      }
      open.add(client);
      try {
        workers.execute(() -> serve(client));
      } catch (RuntimeException rejected) {
        closeQuietly(client); // pool already shut down
      }
    }
  }

  private void serve(Socket client) {
    // Closing the input stream closes the socket, so it is listed after the socket and closed first,
    // once the response below has been written and flushed.
    try (client;
        BufferedInputStream in = new BufferedInputStream(client.getInputStream())) {
      client.setSoTimeout(READ_TIMEOUT_MS);
      Request request = readRequest(in);
      Response response;
      try {
        response = handler.apply(request);
        if (response == null) throw new IllegalStateException("handler returned null");
      } catch (Throwable t) {
        failures.add(t);
        System.err.println("RawHttpServer handler failed, answering 500: " + t);
        t.printStackTrace();
        response = new Response(500, Map.of());
      }
      write(client.getOutputStream(), response);
    } catch (IOException ignored) {
      // client went away or the request was malformed; nothing useful to report
    } finally {
      open.remove(client);
    }
  }

  private static Request readRequest(InputStream in) throws IOException {
    ByteArrayOutputStream head = new ByteArrayOutputStream();
    int matched = 0; // progress through "\r\n\r\n"
    final int[] terminator = {'\r', '\n', '\r', '\n'};
    while (matched < 4) {
      int b = in.read();
      if (b < 0) throw new IOException("connection closed before the request head ended");
      if (head.size() >= MAX_HEAD_BYTES) throw new IOException("request head too large");
      head.write(b);
      if (b == terminator[matched]) matched++;
      else matched = (b == '\r') ? 1 : 0;
    }
    String[] lines = head.toString(StandardCharsets.ISO_8859_1).split("\r\n");
    String[] requestLine = lines[0].split(" ");
    if (requestLine.length < 2) throw new IOException("bad request line: " + lines[0]);
    Map<String, String> headers = new LinkedHashMap<>();
    for (int i = 1; i < lines.length; i++) {
      int colon = lines[i].indexOf(':');
      if (colon <= 0) continue;
      headers.put(
          lines[i].substring(0, colon).trim().toLowerCase(Locale.ROOT),
          lines[i].substring(colon + 1).trim());
    }
    return new Request(requestLine[0], requestLine[1], Collections.unmodifiableMap(headers));
  }

  private static void write(OutputStream out, Response response) throws IOException {
    StringBuilder sb = new StringBuilder();
    sb.append("HTTP/1.1 ").append(response.status()).append(' ').append(reason(response.status())).append("\r\n");
    for (Map.Entry<String, String> h : response.headers().entrySet()) {
      sb.append(h.getKey()).append(": ").append(h.getValue()).append("\r\n");
    }
    sb.append("Content-Length: 0\r\nConnection: close\r\n\r\n");
    out.write(sb.toString().getBytes(StandardCharsets.ISO_8859_1));
    out.flush();
  }

  private static String reason(int status) {
    return switch (status) {
      case 200 -> "OK";
      case 204 -> "No Content";
      case 400 -> "Bad Request";
      case 404 -> "Not Found";
      case 500 -> "Internal Server Error";
      default -> "Status";
    };
  }

  private static void closeQuietly(Socket s) {
    try {
      s.close();
    } catch (IOException ignored) {
      // best effort
    }
  }

  @Override
  public void close() {
    closed = true;
    try {
      serverSocket.close(); // unblocks accept() and releases the port
    } catch (IOException ignored) {
      // best effort
    }
    for (Socket s : open) closeQuietly(s);
    workers.shutdownNow();
    try {
      acceptor.join(5_000);
      workers.awaitTermination(5, TimeUnit.SECONDS);
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
    }
  }
}
