require 'sketchup.rb'
require 'extensions.rb'
require 'fileutils'

module CodexSketchUpBridgeLoader
  unless file_loaded?(__FILE__)
    app_data = ENV['APPDATA'] || File.join(ENV['USERPROFILE'], 'AppData', 'Roaming')
    data_dir = File.join(app_data, 'Evai', 'SketchUpLiveMCP')
    log_path = File.join(data_dir, 'bridge.log')
    FileUtils.mkdir_p(data_dir)
    File.open(log_path, 'a') { |f| f.puts("#{Time.now} loader start #{__FILE__}") }
    extension = SketchupExtension.new(
      'Codex SketchUp Bridge',
      File.join('codex_sketchup_bridge', 'main')
    )
    extension.description = 'Local bridge that lets Codex MCP execute SketchUp Ruby for real-time modeling.'
    extension.version = '0.1.0'
    extension.creator = 'Codex'
    Sketchup.register_extension(extension, true)
    begin
      require File.join(File.dirname(__FILE__), 'codex_sketchup_bridge', 'main')
      File.open(log_path, 'a') { |f| f.puts("#{Time.now} loader required main") }
    rescue Exception => e
      File.open(log_path, 'a') { |f| f.puts("#{Time.now} loader error #{e.class}: #{e.message}\n#{e.backtrace&.join("\n")}") }
      raise
    end
    file_loaded(__FILE__)
  end
end
