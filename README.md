# Tieba Post Backup Tool

![version](https://img.shields.io/badge/version-3.1.0--dev.0-green)

[百度贴吧贴子备份工具-演示](https://www.bilibili.com/video/BV1A8NteREva/)

[在线备份服务（免费）](https://124.222.177.66/tpbt/)


## 备份脚本

旧版脚本：https://greasyfork.org/scripts/526166-tieba-post-backup-tool

目前正在改版，预计于 v3.1 上线。旧版脚本理论上仍可提供备份功能，但不再维护。


## HTTP API

网页和自动化工具共用 `/api/v1`。向 `/api/v1/posts/{post_id}/jobs` 发送空的 POST 请求，然后轮询响应的 `Location`。任务完成后，使用 `backup.id` 获取预览、贴子 JSON 或 TAR 归档。

部署后的 `<base_path>/api/v1/docs` 提供接口文档，`<base_path>/api/v1/openapi.json` 提供机器可读的描述。[OpenAPI 3.1.0 规范文件](docs/openapi.json)


## 本地部署备份服务

见 [deploy.md](docs/deploy.md)


## License

MIT
