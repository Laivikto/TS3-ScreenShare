set(TS3SDK_DIR "${CMAKE_SOURCE_DIR}/third_party/ts3sdk")
if(NOT EXISTS "${TS3SDK_DIR}/include/ts3_functions.h")
    message(FATAL_ERROR "未找到 TeamSpeak 3 插件 SDK：${TS3SDK_DIR}（请先运行 scripts/setup.ps1）")
endif()

add_library(TS3ScreenShare_win64 SHARED
    src/plugin.c
    src/util.c
    src/pipe_bridge.c
    src/sig_proto.c
)

target_include_directories(TS3ScreenShare_win64 PRIVATE
    "${CMAKE_CURRENT_SOURCE_DIR}/src"
    "${TS3SDK_DIR}/include"
)

target_compile_features(TS3ScreenShare_win64 PRIVATE c_std_11)

if(MSVC)
    target_compile_options(TS3ScreenShare_win64 PRIVATE /W3 /utf-8)
    target_link_libraries(TS3ScreenShare_win64 PRIVATE advapi32 bcrypt shell32)
else()
    target_compile_options(TS3ScreenShare_win64 PRIVATE -Wall -Wextra -Wno-unused-parameter -Wno-unused-function -O2)
    target_link_options(TS3ScreenShare_win64 PRIVATE -static-libgcc)
    target_link_libraries(TS3ScreenShare_win64 PRIVATE advapi32 bcrypt shell32)
    # 版本资源由 scripts/build.ps1 先用 windres 编译为 ts3plugin.res（项目路径可能含空格，不能交给 CMake RC 规则）
    if(EXISTS "${CMAKE_BINARY_DIR}/ts3plugin.res")
        target_link_options(TS3ScreenShare_win64 PRIVATE "${CMAKE_BINARY_DIR}/ts3plugin.res")
    endif()
endif()

set_target_properties(TS3ScreenShare_win64 PROPERTIES
    PREFIX ""
    OUTPUT_NAME "TS3ScreenShare_win64"
    RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}/bin"
    LIBRARY_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}/bin"
)

# 输出插件图标（可选）：标题菜单目前不使用自定义图标
