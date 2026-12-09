package org.aiknowledgebase.controller;

import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.http.converter.HttpMessageNotWritableException;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.context.request.async.AsyncRequestTimeoutException;

import java.util.LinkedHashMap;
import java.util.Map;

@RestControllerAdvice
public class GlobalExceptionHandler {

    @ExceptionHandler(IllegalArgumentException.class)
    @ResponseStatus(HttpStatus.UNAUTHORIZED)
    public Map<String, Object> handleIllegalArgumentException(IllegalArgumentException e) {
        return Map.of(
                "message", e.getMessage()
        );
    }

    /**
     * 流式端点一旦 response committed（Tomcat 已写 Content-Type: application/x-ndjson），
     * Spring 就找不到 MessageConverter 把 Map 序列化成 x-ndjson → HttpMessageNotWritableException
     * → 又回到全局处理器 → 死循环。流式阶段任何异常只能往流里写 error 事件并以 done 收尾。
     * 这个分支与 async 超时共用同一套语义，避免再抛新异常。
     */
    @ExceptionHandler(AsyncRequestTimeoutException.class)
    public void handleAsyncTimeout(AsyncRequestTimeoutException e,
                                   HttpServletRequest request,
                                   HttpServletResponse response) {
        // 响应已提交：尝试往流里写一条 error 事件，让客户端知道这一题失败了。
        // 写不进去（客户端已断开）就放弃，不要再抛新异常。
        if (response.isCommitted()) {
            try {
                Map<String, Object> ev = new LinkedHashMap<>();
                ev.put("type", "error");
                ev.put("data", "服务端异步超时，请稍后重试。");
                response.setContentType(MediaType.APPLICATION_JSON_VALUE); // 防御：确保 converter 找到
                response.getOutputStream().write(
                        ("{\"type\":\"error\",\"data\":\"服务端异步超时，请稍后重试。\"}").getBytes(java.nio.charset.StandardCharsets.UTF_8)
                );
                response.getOutputStream().write('\n');
                response.getOutputStream().flush();
            } catch (Exception ignored) {
                // 客户端已断，写不进去就算了
            }
        }
        // 未提交的极端情况：完成响应，让 Spring 正常结束
        response.setStatus(HttpStatus.INTERNAL_SERVER_ERROR.value());
    }

    @ExceptionHandler(HttpMessageNotWritableException.class)
    public void handleNotWritable(HttpMessageNotWritableException e,
                                  HttpServletRequest request,
                                  HttpServletResponse response) {
        // 通常发生在流式端点已提交后还在尝试序列化错误响应；
        // 与 AsyncRequestTimeoutException 同路径，不再抛新异常避免循环。
        if (!response.isCommitted()) {
            try {
                response.setStatus(HttpStatus.INTERNAL_SERVER_ERROR.value());
                response.setContentType(MediaType.APPLICATION_JSON_VALUE);
                response.getWriter().write("{\"message\":\"服务端内部错误（流式响应已提交，无法回写错误详情）\"}");
            } catch (Exception ignored) {
                // 写不进去就算了
            }
        }
        // 已提交：尝试给客户端发一条 error 事件，让评测脚本能区分 degraded / network_error
        else {
            try {
                response.setContentType(MediaType.APPLICATION_JSON_VALUE); // converter 兜底
                response.getOutputStream().write(
                        ("{\"type\":\"error\",\"data\":\"服务端流式错误（响应已提交）\"}").getBytes(java.nio.charset.StandardCharsets.UTF_8)
                );
                response.getOutputStream().write('\n');
                response.getOutputStream().flush();
            } catch (Exception ignored) {
                // 客户端已断
            }
        }
    }

    @ExceptionHandler(Exception.class)
    @ResponseStatus(HttpStatus.INTERNAL_SERVER_ERROR)
    public Map<String, Object> handleException(Exception e) {
        return Map.of(
                "message", "服务器内部错误：" + e.getMessage()
        );
    }
}
