cmake_minimum_required(VERSION 3.16)
project(TS3ScreenShare VERSION 1.2.4 LANGUAGES C)

# 版本唯一来源：顶层 CMake project(VERSION)。插件通过 TS3SS_VERSION 宏读取。

# TS3-ScreenShare V1.0 顶层构建脚本
# 仅负责 TS3 客户端插件 DLL；独立辅助程序 ScreenShare.exe 由 .NET 8 (app/) 构建。
# 支持 MSVC 与 MinGW-w64 x64（见 docs/BUILD.md）。

if(NOT CMAKE_SIZEOF_VOID_P EQUAL 8)
    message(FATAL_ERROR "TS3-ScreenShare 仅支持 64 位 (x64) 构建")
endif()

if(MSVC)
    add_compile_options(/utf-8 /W3)
endif()

add_subdirectory(plugin)