# WAG 凭据代理（原型）

按 [draft-carleton-workload-authz-grant-02](https://datatracker.ietf.org/doc/draft-carleton-workload-authz-grant/)（Workload Authorization Grant，下称 WAG）做的凭据代理示例：在 Agent 跑起来之前，用本机的发行方私钥签一张几分钟就过期的授权单，拿去授权服务器换一张只能用在一个资源上的短命令牌，再把令牌交给 Agent。Agent 拿不到私钥，也拿不到授权单本身。

## 定位

- **外围代理，不进内核。** 中台只管收、分、派、记，不签名、不换令牌、不连授权服务器。这个代理是包在 Agent 外面的一层，写进规则的 `agent.program`，或者包在任意命令行工具外面用。
- **零依赖。** 只用 Node 24 自带的 `node:crypto`、`node:fs`、`node:child_process` 和全局 `fetch`，不装任何包。
- **原型。** 用来验证流程和安全边界；正式用之前要接你自己的发行方注册和授权服务器。

## 文件

| 文件        | 做什么                                                                                                      |
| ----------- | ----------------------------------------------------------------------------------------------------------- |
| `wag.ts`    | 生成 P-256 密钥和 JWKS；签发、校验 WAG；按 RFC 7523 + RFC 8707 换令牌；把换令牌的失败分成“要人处理”和“重试” |
| `broker.ts` | 命令行包装：读本地配置和私钥 → 签 WAG → 换令牌 → 只把令牌放进子命令的环境变量后启动它                       |

## 用法

1. 生成发行方密钥，把私钥存成 PKCS#8 PEM，公钥 JWKS 交给授权服务器登记（`generateIssuerKeys`、`exportJwks`）。
2. 写一份只有你能改的配置 `broker.json`：

```json
{
  "issuer": "https://workloads.example.com",
  "kid": "key-1",
  "privateKeyFile": "issuer.pem",
  "subject": "workload:ci-runner",
  "audience": "https://as.example.com",
  "tokenEndpoint": "https://as.example.com/token",
  "resource": "https://api.example.com/repos",
  "scope": "repo:read",
  "tokenEnv": "WAG_ACCESS_TOKEN",
  "passEnv": ["HTTPS_PROXY"],
  "scrubEnv": ["SIGNING_KEY_PATH"]
}
```

3. 包住要跑的命令：

```sh
node examples/recipes/wag-broker/broker.ts broker.json -- your-agent --flag
# 或者
WAG_BROKER_CONFIG=broker.json node examples/recipes/wag-broker/broker.ts -- your-agent --flag
```

子命令在 `WAG_ACCESS_TOKEN`（可用 `tokenEnv` 改名）里拿到令牌。`privateKeyFile` 相对配置文件所在目录。

退出码：子命令的退出码原样返回；换令牌临时失败（授权服务器忙、限流、连不上）返回 75，可以过几分钟再派；需要人处理（范围或资源不被允许、发行方没登记、被拒绝、对方发了长期刷新令牌）返回 77，子命令不会启动。失败原因以一行 JSON 写在标准错误里，`action` 是 `retry` 或 `ask_owner`。

## 安全边界

- **身份和权限只来自本地配置。** `sub`、`scope`、`resource` 全部写死在 `broker.json`；命令行 `--` 之后的参数、标准输入、事件文字和环境变量都不会变成身份或权限。
- **子命令只拿到最小运行环境与交换后的令牌。** 子进程环境只按最小系统变量白名单及可选 `passEnv` 放行，同时剥离所有 `WAG_BROKER_*` 与 `scrubEnv` 变量；未列出的父进程环境变量、私钥路径和 WAG 本身都不会进入子进程。由于子进程仍以当前系统账号运行，要阻止子进程直接读取磁盘上的 `issuer.pem`，仍须按 [SECURITY.md](../../../SECURITY.md#L14) 使用独立的系统账号或容器做文件系统隔离。
- **授权单短命且受众唯一。** 默认 300 秒，最长 900 秒；`aud` 必须是单个目标字符串；`iss` 必须是不带查询串和片段的 `https://` 地址；签发强制要求 EC P-256 私钥。
- **校验只认登记与完整有效期。** `verifyWag` 先校验登记与授权单里的 `iss` 均为带 `://` 的 `https://` 地址，禁止同一 `iss` 混用有租户和无租户登记，也禁止保留字段（含 `nickname`）作租户键；随后只按 `iss`（多租户时再加唯一租户字段，并将租户写入 `identity` 与防重放作用域）找唯一一条登记，从登记的 JWKS 里按 `kid` 选出唯一匹配且符合 ES256 验签用途（校验 `kty`/`crv` 与可选的 `alg`、`use`、无重复且兼容的 `key_ops`）的公钥验签；头里带的 `jwk`、`jku`、`x5u`、`x5c` 一律不看。还会检查 `typ` 必须是 `oauth-wag+jwt` 或等价的 `application/oauth-wag+jwt`（不区分大小写）、`alg` 必须是 `ES256`、`aud`、`nbf`、`exp`（到期边界即拒且须晚于 `iat`）、`iat`、总时长，以及可选的按登记分区隔离的 `jti` 防重放。
- **昵称只做展示。** `nickname` 最多 64 个字，不能作租户区分字段，不参与身份，也不应该用在任何授权判断里。
- **只收 Bearer 且拒收刷新令牌。** `exchangeWag` 要求 `resource` 为不带 `#` 片段的绝对 URI，响应里的 `token_type` 必须是 `Bearer`（不区分大小写，缺失或其他类型一律拒绝）；授权服务器若返回 `refresh_token`，整次交换作废。
- **换令牌的地址必须是 https。** 只有本机回环地址允许明文 http，方便本地测试。

## 测试

```sh
node --disable-warning=ExperimentalWarning --test tests/wag-broker.test.ts
```

测试在 `127.0.0.1` 随机端口起一个本地假授权服务器，走完整链路，并覆盖伪造、篡改、租户、重放、刷新令牌、错误分流和子进程环境隔离。
