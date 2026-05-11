# Webhook 投递与重试中心

一个功能完整的 Webhook 投递系统，支持事件订阅、自动投递、失败重试和签名校验。

## 快速启动

```bash
docker build -t docker-question-036 .
docker run -d -p 18036:3000 --name docker-question-036 docker-question-036
```

容器会自动初始化 SQLite 数据库并启动服务。可用下面的命令做冒烟验证：

```bash
curl http://127.0.0.1:18036/health
curl http://127.0.0.1:18036/api/endpoints
```

## 技术栈

- **运行时**: Node.js 20+
- **语言**: TypeScript
- **Web 框架**: Fastify
- **ORM**: Prisma
- **数据库**: SQLite
- **测试框架**: Vitest

## API 参考

### 健康检查

```http
GET /health
```

### 端点管理

```http
POST /api/endpoints
Content-Type: application/json

{
  "url": "https://example.com/webhook",
  "eventTypes": "order.*, payment.failed",
  "isActive": true,
  "secret": "optional-custom-secret"
}
```

```http
GET /api/endpoints
```

### 事件管理

```http
POST /api/events
Content-Type: application/json

{
  "eventType": "order.created",
  "payload": {
    "orderId": "ORD-001",
    "amount": 99.99
  }
}
```

```http
GET /api/events
```

### 投递管理

```http
GET /api/deliveries
GET /api/deliveries/failed
POST /api/deliveries/:id/retry
```

## 验证命令

```bash
# 检查容器运行状态
docker ps | grep docker-question-036

# 健康检查
curl -fsS http://127.0.0.1:18036/health

# 查看端点列表
curl -fsS http://127.0.0.1:18036/api/endpoints

# 运行测试
docker exec docker-question-036 npm test

# 检查 git baseline
docker exec docker-question-036 git status --short
```

## 许可证

MIT