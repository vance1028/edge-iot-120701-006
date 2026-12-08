# 光纤测温断点后的双端观测

合成现场使用本地独立设备进程。用 Node.js 22.14.0，无第三方依赖。可在不同终端分别启动两类设备，测试会开独立进程直接读取、写入、观测和复位。

```text
npm run probe -- old 7660
npm run probe -- new 7661
npm test
```

## 班次合成与交付查询

`bench/survey.mjs` 把询问机、光开关和独立标校器的班次观测合成可交付的监测结论：设备时钟按场地表偏移对齐（可回绕），relay 转来的重复采样只取先到的一份；里程按改接时所用的参考段换算，换了光开关位置后同一反射时间落在不同实际段；长、短脉冲的确证分别归集，不进同一实际采样窗；已交付范围保留原拓扑与参照，恢复的位置不回填历史盲窗；新接段只在独立标校和相邻区位可核实后交付。

```text
npm run survey -- report                          # 全班次合成报告（默认）
npm run survey -- coverage --shelf 3 --at 80      # 同一货架的当前覆盖
npm run survey -- blind-windows --zone far        # 过去的盲窗
npm run survey -- promise --zone far --at 65      # 调脉冲前可承诺的监测级别
```

监测级别：`full` 为询问机直接覆盖且在量程内，`tagged` 为只能靠独立标签核查（`alternate` 规定的频度与有效读数），`blind` 为无可承诺。另一套光路与班次可用 `--site/--workday/--samples` 指向另一组资料重新办理改接。

`data/site.json` 为场地与设备表，`data/workday.json` 为班次观测和业务来件，`data/samples.json` 保存小块合成原码。设备启动采用设备表静态值，不重放交班记录。各接口与时间字段见《接线》。

| 设备 | 协议 | 字段顺序 | 能力 |
| --- | --- | --- | --- |
| old | tcp | 端号、时延槽、强度、脉宽码、周期 | 可配置 |
| new | http | 端号、时延槽、波段 A 和 B 衰减、质量、周期 | 可配置 |
| switch | tcp | 请求连路、实际连路、端头、命令 | 可配置 |
| reference | http | 货架号、实测温度下上界、触发号 | 读取与观测 |
